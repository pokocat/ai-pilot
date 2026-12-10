// 运营方案 · 企业资料与建档的目录（唯一真相源）：每一项的叫法、分区、是否必填、存在哪；建档四题的选项。
// 叫法、例句、选项全部照设计稿定稿副本（声量AI 仓库 docs/design/studio/ops-plan/ 的 Profile / Onboard 画板），
// 改文字只改这里，前端随接口拿，不另存一份。契约见 docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md。
import type {
  BizOnboardingCatalog,
  BizOnboardingQuestionKey,
  BizProfileItemKey,
  BizProfileSectionKey,
  BusinessFormKey,
} from '../../../shared/contracts';
import { industryChoices } from './industryPacks.js';

/** 三个用现有列当真值的项；其余都是 UserFact。 */
export type BizColumn = 'tenant_name' | 'profile_industry' | 'profile_pain';

export interface BizItemDef {
  key: BizProfileItemKey;
  label: string;
  section: BizProfileSectionKey;
  required: boolean;
  /** 主存储：UserFact 的 factKey；列项另有 column，factKey 是来源记录的 key。 */
  factKey: string;
  column?: BizColumn;
  /** 多选项的值类型：forms = 经营形态 key，labels = 选项叫法。 */
  multi?: 'forms' | 'labels';
  /** 「还缺」里的例句（只有必填项用）。 */
  placeholder?: string;
}

export const BIZ_SECTIONS: { key: BizProfileSectionKey; title: string }[] = [
  { key: 'basic', title: '基本信息' },
  { key: 'product', title: '产品与客户' },
  { key: 'boss', title: '老板与出镜' },
  { key: 'goal', title: '目标与约束' },
];

export const BIZ_ITEMS: BizItemDef[] = [
  { key: 'company_name', label: '企业名称', section: 'basic', required: true, factKey: 'biz.company_name', column: 'tenant_name', placeholder: '例如：麦香烘焙' },
  { key: 'industry', label: '行业', section: 'basic', required: true, factKey: 'biz.industry', column: 'profile_industry', placeholder: '例如：餐饮' },
  { key: 'business_forms', label: '经营形态', section: 'basic', required: true, factKey: 'biz.business_forms', multi: 'forms', placeholder: '例如：本地门店' },
  { key: 'location', label: '所在地和服务范围', section: 'basic', required: true, factKey: 'biz.location', placeholder: '例如：杭州滨江 · 同城，到店和外卖' },
  { key: 'scale', label: '规模', section: 'basic', required: false, factKey: 'biz.scale' },
  { key: 'operating_years', label: '经营年限', section: 'basic', required: false, factKey: 'company.operating_years' },
  { key: 'main_offer', label: '主营产品或服务', section: 'product', required: true, factKey: 'biz.main_offer', placeholder: '例如：面包和蛋糕' },
  { key: 'price_range', label: '价格带', section: 'product', required: false, factKey: 'biz.price_range' },
  { key: 'selling_points', label: '核心卖点', section: 'product', required: false, factKey: 'biz.selling_points' },
  { key: 'customer_type', label: '客户是谁', section: 'product', required: true, factKey: 'biz.customer_type', placeholder: '例如：附近小区居民' },
  { key: 'acquisition_channels', label: '客户从哪来', section: 'product', required: false, factKey: 'biz.acquisition_channels', multi: 'labels' },
  { key: 'close_method', label: '怎么成交', section: 'product', required: false, factKey: 'biz.close_method' },
  { key: 'sales_cycle', label: '成交周期', section: 'product', required: false, factKey: 'biz.sales_cycle' },
  { key: 'presenter', label: '出镜的人', section: 'boss', required: true, factKey: 'biz.presenter', placeholder: '例如：店主本人' },
  { key: 'persona', label: '人设', section: 'boss', required: false, factKey: 'biz.persona' },
  { key: 'catchphrase', label: '口头禅', section: 'boss', required: false, factKey: 'biz.catchphrase' },
  { key: 'on_camera_style', label: '出镜方式', section: 'boss', required: false, factKey: 'biz.on_camera_style' },
  { key: 'reply_tone', label: '回复口吻', section: 'boss', required: false, factKey: 'biz.reply_tone' },
  { key: 'taboos', label: '不能说的话', section: 'boss', required: false, factKey: 'biz.taboos' },
  { key: 'current_stage', label: '现在的阶段', section: 'goal', required: false, factKey: 'biz.current_stage' },
  { key: 'top_problem', label: '最想先解决的问题', section: 'goal', required: true, factKey: 'biz.top_problem', column: 'profile_pain', placeholder: '例如：工作日下午客人少' },
  { key: 'goal', label: '目标', section: 'goal', required: false, factKey: 'biz.goal' },
  { key: 'budget', label: '预算', section: 'goal', required: false, factKey: 'constraint.current_budget' },
  { key: 'weekly_time', label: '每周能投入的时间', section: 'goal', required: true, factKey: 'biz.weekly_time', placeholder: '例如：拍 2 到 3 次，每次约 20 分钟' },
  { key: 'publish_channels', label: '发布平台', section: 'goal', required: false, factKey: 'biz.publish_channels', multi: 'labels', placeholder: '例如：抖音、视频号' },
];

/** 「还缺」的顺序照画板 Profile.dc.html 的 MISS（与上表的必填项相同，但顺序不同）。 */
export const BIZ_MISSING_ORDER: BizProfileItemKey[] = [
  'company_name', 'industry', 'business_forms', 'location', 'main_offer', 'customer_type', 'presenter', 'top_problem', 'weekly_time',
];

/** 老用户确认列表的 7 项，顺序照画板 Onboard.dc.html 的 KNOWN。 */
export const BIZ_KNOWN_KEYS: BizProfileItemKey[] = [
  'company_name', 'business_forms', 'industry', 'location', 'current_stage', 'top_problem', 'weekly_time',
];

const BY_KEY = new Map(BIZ_ITEMS.map((d) => [d.key, d] as const));
const BY_FACT_KEY = new Map(BIZ_ITEMS.map((d) => [d.factKey, d] as const));

export function bizItemDef(key: string): BizItemDef | null {
  return BY_KEY.get(key as BizProfileItemKey) ?? null;
}

export function bizItemDefByFactKey(factKey: string): BizItemDef | null {
  return BY_FACT_KEY.get(factKey) ?? null;
}

/** 本功能新起的 factKey 前缀；这些记录只经 /business-profile 管，不进 /facts。 */
export const BIZ_FACT_PREFIX = 'biz.';

export const BIZ_VALUE_MAX = 500;

// —— 建档四题（Onboard.dc.html 脚本的 FORMS / SRC / FIX / TIMES） ——

export const BUSINESS_FORMS: { key: BusinessFormKey; label: string }[] = [
  { key: 'local_store', label: '本地门店' },
  { key: 'factory', label: '工厂与制造' },
  { key: 'wholesale', label: '批发贸易' },
  { key: 'ecommerce', label: '电商' },
  { key: 'pro_service', label: '专业服务' },
  { key: 'personal_ip', label: '个人 IP' },
];

const ACQUISITION_BY_FORM: Record<BusinessFormKey, string[]> = {
  local_store: ['老客介绍', '大众点评', '路过进店', '抖音'],
  factory: ['老客户返单', '展会', '1688 等平台', '业务员', '抖音'],
  wholesale: ['老客户返单', '展会', '1688 等平台', '业务员', '抖音'],
  ecommerce: ['平台搜索', '直播', '达人带货', '老客复购', '抖音'],
  pro_service: ['老客户介绍', '搜索', '行业活动', '抖音'],
  personal_ip: ['抖音', '视频号', '朋友圈', '社群'],
};

const TOP_PROBLEM_BY_FORM: Record<BusinessFormKey, string[]> = {
  local_store: ['新客太少', '老客不回头', '团购卖不动'],
  factory: ['询盘太少', '询盘多成单少', '只靠老客户'],
  wholesale: ['询盘太少', '询盘多成单少', '只靠老客户'],
  ecommerce: ['进店人少', '下单的少', '复购低'],
  pro_service: ['咨询太少', '面谈多签约少', '只靠熟人介绍'],
  personal_ip: ['涨粉慢', '不知道怎么变现'],
};

const TOP_PROBLEM_COMMON = ['不知道拍什么'];
const WEEKLY_TIME = ['1 次，20 分钟', '2 到 3 次', '每天都行'];
/** 「你主要在哪些平台发」的选项（统筹 2026-12-10）。运营计划的发布平台按它排，没答按抖音。 */
export const PUBLISH_CHANNELS = ['抖音', '视频号', '小红书', '快手'];
export const DEFAULT_PUBLISH_CHANNELS = ['抖音'];

export const ONBOARDING_QUESTIONS: BizOnboardingQuestionKey[] = ['biz_type', 'acquisition', 'top_problem', 'weekly_time', 'channels'];

export function onboardingCatalog(): BizOnboardingCatalog {
  return {
    businessForms: BUSINESS_FORMS.map((f) => ({ ...f })),
    industries: industryChoices(),
    acquisitionByForm: structuredClone(ACQUISITION_BY_FORM),
    topProblemByForm: structuredClone(TOP_PROBLEM_BY_FORM),
    topProblemCommon: [...TOP_PROBLEM_COMMON],
    weeklyTime: [...WEEKLY_TIME],
    publishChannels: [...PUBLISH_CHANNELS],
  };
}

const uniq = (arr: string[]) => arr.filter((x, i) => arr.indexOf(x) === i);

/** 画板的合并规则：按选择顺序依次取，同名只留第一次。 */
export function acquisitionOptions(forms: BusinessFormKey[]): string[] {
  return uniq(forms.flatMap((f) => ACQUISITION_BY_FORM[f] ?? []));
}

export function topProblemOptions(forms: BusinessFormKey[]): string[] {
  return forms.length ? uniq([...forms.flatMap((f) => TOP_PROBLEM_BY_FORM[f] ?? []), ...TOP_PROBLEM_COMMON]) : [];
}

export function weeklyTimeOptions(): string[] {
  return [...WEEKLY_TIME];
}

export function businessFormLabel(key: string): string | null {
  return BUSINESS_FORMS.find((f) => f.key === key)?.label ?? null;
}

export function businessFormKeyOf(label: string): BusinessFormKey | null {
  const t = label.trim();
  return BUSINESS_FORMS.find((f) => f.label === t || f.key === t)?.key ?? null;
}

/** 多选文字的分隔：存「、」连接；读时兼容逗号、顿号、斜杠。 */
export function splitMulti(text: string): string[] {
  return text.split(/[、,，/；;]/).map((s) => s.trim()).filter(Boolean);
}
