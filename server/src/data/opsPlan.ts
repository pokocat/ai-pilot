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
/**
 * 这一期不排要你实拍的内容（统筹 2026-12-10：不做运营人工剪辑，以后上老板自己操作的混剪再打开）。
 * 关着时新排的任务全部由 Agent 制作；上面按类型的对应是 Plan 画板的原样，留给混剪上线后用。
 */
export const OPS_SHOOT_OPEN = false;
export const opsMaterialOf = (t: OpsContentType): 'shoot' | 'ai' => (OPS_SHOOT_OPEN ? OPS_MATERIAL_BY_TYPE[t] : 'ai');

/** 成片形式：照 Plan 画板，平台由声量AI 定、这里不写。 */
export const OPS_DURATION_BY_TYPE: Record<OpsContentType, number> = { persona: 30, knowledge: 25, story: 15, seeding: 30, ad: 20 };
export const OPS_FORM = '竖屏视频';
export const opsFormatText = (t: OpsContentType) => `${OPS_DURATION_BY_TYPE[t]} 秒${OPS_FORM}`;

/** 不用拍的内容，素材一栏照 Plan 画板原话。 */
export const OPS_AI_MATERIAL_HINT: Partial<Record<OpsContentType, string>> = {
  story: 'Agent 用 AI 生成画面，使用企业的固定形象',
  ad: 'Agent 用店里已有素材和活动海报剪辑',
};

/** 声量AI 发布前一天几点开工（北京时间，OpsPlanProductionService.nightBefore）；参谋团「接下来要做的事」照这个写。 */
export const OPS_MAKE_AT = '21:00';
/** 每周日几点提醒回填（北京时间，声量AI 发站内通知）。 */
export const OPS_BACKFILL_AT = '20:00';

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
  profile_visits: '主页访问', leads: '线索', consults: '跟进', deals: '成交',
};

// —— 第四段：回填与数据页 ——

/** 线索三步的叫法，按经营形态（同声量AI ops-plan-system-design.md §2 取值表）。 */
export const OPS_FUNNEL_STEPS = ['leads', 'consults', 'deals'] as const;
export type OpsFunnelStep = typeof OPS_FUNNEL_STEPS[number];
export const OPS_FUNNEL_LABELS: Record<string, [string, string, string]> = {
  local_store: ['咨询', '到店', '核销'],
  factory: ['询盘', '报价', '成单'],
  wholesale: ['询盘', '报价', '成单'],
  ecommerce: ['进店', '下单', '复购'],
  pro_service: ['留资', '面谈', '签约'],
  personal_ip: ['咨询', '下单', '复购'],
};
export const OPS_FUNNEL_GENERIC: [string, string, string] = ['线索', '跟进', '成交'];
export const opsFunnelLabels = (form: string | null | undefined): [string, string, string] =>
  (form && OPS_FUNNEL_LABELS[form]) || OPS_FUNNEL_GENERIC;

/** 方案指标 key → 判断用的通用 key：`local_store.leads` → leads。 */
export function opsMetricBase(key: string): string {
  const i = key.indexOf('.');
  const step = i > 0 ? key.slice(i + 1) : key;
  return i > 0 && (OPS_FUNNEL_STEPS as readonly string[]).includes(step) ? step : key;
}
/** 指标叫法：线索三步按经营形态（方案 key 自带形态时按它）。 */
export function opsMetricLabel(key: string, form: string | null | undefined): string {
  const i = key.indexOf('.');
  const ownForm = i > 0 ? key.slice(0, i) : null;
  const base = opsMetricBase(key);
  const step = OPS_FUNNEL_STEPS.indexOf(base as OpsFunnelStep);
  if (step >= 0) return opsFunnelLabels(ownForm ?? form)[step];
  return OPS_METRIC_LABELS[base] ?? key;
}

/** 发布平台。 */
export const OPS_PLATFORMS = ['douyin', 'shipinhao', 'xiaohongshu', 'kuaishou', 'other'] as const;
export type OpsPlatformKey = typeof OPS_PLATFORMS[number];
export const OPS_PLATFORM_LABELS: Record<OpsPlatformKey, string> = {
  douyin: '抖音', shipinhao: '视频号', xiaohongshu: '小红书', kuaishou: '快手', other: '未分平台',
};
/** 声量AI 发布渠道的叫法 → 平台 key（认不出的归 other）。 */
export function opsPlatformOf(name: string): OpsPlatformKey {
  const n = name.trim();
  const hit = (Object.entries(OPS_PLATFORM_LABELS) as [OpsPlatformKey, string][]).find(([k, l]) => k === n || l === n);
  return hit ? hit[0] : 'other';
}

/** 每条内容的指标（回填、截图识别共用）。kind=rate 是 0–100 的百分数。 */
export const OPS_POST_METRICS = [
  { key: 'plays', label: '播放', unit: '次', kind: 'count' },
  { key: 'completionRate', label: '完播率', unit: '%', kind: 'rate' },
  { key: 'interactions', label: '互动', unit: '次', kind: 'count' },
  { key: 'engagementRate', label: '互动率', unit: '%', kind: 'rate' },
  { key: 'localShare', label: '同城播放占比', unit: '%', kind: 'rate' },
  { key: 'followersGained', label: '涨粉', unit: '人', kind: 'count' },
  { key: 'profileVisits', label: '主页访问', unit: '次', kind: 'count' },
  { key: 'leads', label: '线索', unit: '个', kind: 'count' },
] as const;
export type OpsPostMetricKey = typeof OPS_POST_METRICS[number]['key'];
/** 回填表单固定出的项；其余三项只在方案阶段指标用到时出。 */
export const OPS_POST_FIELDS_ALWAYS: OpsPostMetricKey[] = ['plays', 'completionRate', 'interactions', 'followersGained', 'leads'];
export const OPS_POST_FIELD_BY_PLAN_METRIC: Record<string, OpsPostMetricKey> = {
  local_play_share: 'localShare', profile_visits: 'profileVisits', engagement_rate: 'engagementRate',
};
/** 截图识别、回填每天的次数上限（每份开通）。 */
export const OPS_RECOGNIZE_DAILY_LIMIT = 20;
/** 和同行比：至少多少个人才显示。 */
export const OPS_PEER_MIN_SAMPLE = 10;

/** 选题、周复盘每份开通每天最多调几次模型。 */
export const OPS_MODEL_DAILY_LIMIT = 5;

// —— 第四段补：经营数据（画板 4.3「经营数据」、MFill「本周营业额」） ——

export interface OpsBizMetricDef {
  key: string;
  unit: string;
  /** 叫法按经营形态；没列的形态用 label。 */
  label: string;
  labelsByForm?: Partial<Record<string, string>>;
  /** 只对这些经营形态出；不写 = 都出。 */
  forms?: string[];
  kind: 'money' | 'rate' | 'days';
}
/** 画板只画了本地门店（美甲）和工厂（汽配）两套；其余形态的叫法是照取值表补的。 */
export const OPS_BIZ_METRICS: OpsBizMetricDef[] = [
  { key: 'revenue', unit: '元', label: '营业额', kind: 'money',
    labelsByForm: { factory: '出货额', wholesale: '出货额', ecommerce: '销售额', pro_service: '营收', personal_ip: '收入' } },
  { key: 'avg_order_value', unit: '元', label: '客单价', kind: 'money',
    labelsByForm: { factory: '平均订单金额', wholesale: '平均订单金额' } },
  { key: 'new_customer_share', unit: '%', label: '新客占比', kind: 'rate', forms: ['local_store', 'ecommerce', 'personal_ip'] },
  { key: 'repurchase_rate', unit: '%', label: '复购率', kind: 'rate',
    labelsByForm: { factory: '返单率', wholesale: '返单率', pro_service: '续约率' } },
  { key: 'payment_cycle', unit: '天', label: '回款周期', kind: 'days', forms: ['factory', 'wholesale', 'pro_service'] },
];
export const opsBizLabel = (d: OpsBizMetricDef, form: string | null) => (form && d.labelsByForm?.[form]) || d.label;
export const opsBizDefsFor = (form: string | null) => OPS_BIZ_METRICS.filter((d) => !d.forms || (form != null && d.forms.includes(form)));

/** 每条点评：每份开通每天的次数、一次最多几条。 */
export const OPS_COMMENT_DAILY_LIMIT = 5;
export const OPS_COMMENT_BATCH = 12;

/** 画板 4.3「诸葛的点评」的署名：方案里的主理参谋。 */
export const OPS_LEAD_ADVISOR_NAME = '诸葛';
