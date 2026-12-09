// 运营方案参谋团（第五段）。名字、角色、职责、关注的事、权限项照画板 6.1 / 6.2（声量AI 设计稿 Advisors、Team）。
// 人设和说话方式在 server/prompts/ops-advisor-<key>.md；这里只放接口要下发的展示信息和规则。契约 docs/OPS_PLAN_SEGMENT5_CONTRACT.md。

export type OpsAdvisorTier = 'core' | 'plus' | 'data';
export const OPS_CORE_ADVISORS = ['jun', 'bian', 'ip', 'grow', 'copy'] as const;
export const OPS_PLUS_ADVISORS = ['strat', 'ops', 'poster', 'promo', 'brand', 'model', 'fund', 'org'] as const;
export type OpsCoreAdvisor = (typeof OPS_CORE_ADVISORS)[number];
export type OpsPlusAdvisor = (typeof OPS_PLUS_ADVISORS)[number];
export type OpsAdvisorKeyT = OpsCoreAdvisor | OpsPlusAdvisor;

export interface OpsAdvisorGrantDef { key: string; label: string; def: 'auto' | 'confirm'; openingKey?: string }
export interface OpsAdvisorDef {
  key: string; name: string; role: string; title: string; skills: string; duty: string; tier: OpsAdvisorTier;
  watch?: string[];
  grants?: [OpsAdvisorGrantDef, OpsAdvisorGrantDef];
  out?: string;      // plus：产出
  needs?: string;    // data：需要什么
}

export const OPS_ADVISORS: Record<string, OpsAdvisorDef> = {
  jun: { key: 'jun', name: '诸葛', role: '军师', title: '军师', skills: '诊断 · 计划 · 复盘', duty: '制定计划，每周按你回填的数据复盘', tier: 'core',
    watch: ['方案进度和所在阶段', '你每周回填的数据', '内容配比和广告占比'],
    grants: [{ key: 'weekly_review', label: '你回填后生成周复盘', def: 'auto' }, { key: 'adjust_plan', label: '按复盘调整下周计划', def: 'confirm', openingKey: 'adjust_plan' }] },
  bian: { key: 'bian', name: '易谋', role: '编导', title: '短视频编导', skills: '选题 · 钩子 · 脚本', duty: '写选题和脚本，交给 Agent 制作', tier: 'core',
    watch: ['未来 7 天的选题和脚本', '评论里反复出现的问题', '需要你实拍的镜头'],
    grants: [{ key: 'produce_scripts', label: '按计划写脚本，交给 Agent 制作', def: 'auto', openingKey: 'produce_scripts' }, { key: 'swap_topics', label: '更换已排期的选题', def: 'confirm' }] },
  ip: { key: 'ip', name: '鸣璋', role: 'IP', title: '企业 IP 打造官', skills: '定位 · 人设 · 内容支柱', duty: '定老板人设和出镜方式，把住每条内容的口吻', tier: 'core',
    watch: ['老板人设和口头禅', '出镜方式：露不露脸、怎么说话', '人设、干货、剧情三类内容的方向'],
    grants: [{ key: 'check_tone', label: '按人设检查每条脚本的口吻', def: 'auto' }, { key: 'adjust_persona', label: '调整人设', def: 'confirm' }] },
  grow: { key: 'grow', name: '青衍', role: '增长', title: '增长操盘手', skills: '获客 · 转化 · 复购 · 定价', duty: '设计获客和成交活动，带老客户复购', tier: 'core',
    watch: ['体验款和团购怎么定价', '老客复购和老带新', '节日和旺季的活动节奏'],
    grants: [{ key: 'suggest_campaigns', label: '提出活动建议', def: 'auto', openingKey: 'suggest_campaigns' }, { key: 'campaign_adjust', label: '按活动调整已排期的计划', def: 'confirm' }] },
  copy: { key: 'copy', name: '墨言', role: '文案', title: '商业文案官', skills: '卖点 · 多版 · 场景', duty: '写标题、卖点文案和评论回复，你复制就能用', tier: 'core',
    watch: ['视频标题和封面文案', '你发来的评论，写好回复', '活动和朋友圈文案'],
    grants: [{ key: 'reply_comments', label: '按确认过的口吻写回复', def: 'auto', openingKey: 'reply_comments' }, { key: 'price_replies', label: '写涉及价格的回复', def: 'confirm' }] },

  strat: { key: 'strat', name: '观澜', role: '战略', title: '战略诊断官', skills: '定位 · 卡点 · SWOT', duty: '把经营上的难题拆开，给出取舍判断', out: '战略体检', tier: 'plus' },
  ops: { key: 'ops', name: '照微', role: '经营', title: '经营参谋', skills: '经营测算 · 预算 · 复盘', duty: '按你填的经营数据做测算和月度复盘', out: '经营分析', tier: 'plus' },
  poster: { key: 'poster', name: '绘章', role: '海报', title: '海报设计师', skills: '主视觉 · 版式 · 物料', duty: '做产品主图、海报和活动物料', out: '海报设计', tier: 'plus' },
  promo: { key: 'promo', name: '影湛', role: '宣传片', title: '企业宣传片导演', skills: '叙事 · 分镜 · 制作', duty: '写企业宣传片的故事和分镜，交给 Agent 制作', out: '企业宣传片', tier: 'plus' },
  brand: { key: 'brand', name: '声澜', role: '营销', title: '品牌营销官', skills: '海报 · 短视频 · 文案', duty: '把你的打法写成客户愿意转发的内容', out: '营销内容', tier: 'plus' },
  model: { key: 'model', name: '构衡', role: '模式', title: '商业模式设计师', skills: '画布 · 盈利模型 · 定价', duty: '理清怎么收钱、价格怎么定', out: '商业模式画布', tier: 'plus' },
  fund: { key: 'fund', name: '泓策', role: '融资', title: '融资参谋', skills: 'BP · 估值 · 投资人问答', duty: '准备融资材料和投资人问答', out: '融资准备', tier: 'plus' },
  org: { key: 'org', name: '云枢', role: '组织', title: '组织人效顾问', skills: '架构 · 股权 · 激励 · 人效', duty: '理清员工分工、提成和人效', out: '组织优化建议', tier: 'plus' },

  shu: { key: 'shu', name: '徐数', role: '数据', title: '数据参谋', skills: '播放 · 完播 · 线索', duty: '每天自动更新数据，异常时提醒', needs: '绑定抖音账号', tier: 'data' },
  re: { key: 're', name: '马潮', role: '热点', title: '热点参谋', skills: '行业热点 · 节日 · 同行爆款', duty: '跟踪行业热点和同行爆款，提前提醒', needs: '热点数据', tier: 'data' },
  ping: { key: 'ping', name: '婉儿', role: '秘书', title: '评论秘书', skills: '评论 · 私信 · 差评提醒', duty: '自动回复评论和私信，差评马上提醒', needs: '绑定抖音账号', tier: 'data' },
  intel: { key: 'intel', name: '察远', role: '情报', title: '竞争情报官', skills: '对手 · 赛道 · 机会窗口', duty: '盯同行的新视频、价格和打法', needs: '同行数据', tier: 'data' },
};

export const isCoreAdvisor = (k: unknown): k is OpsCoreAdvisor => typeof k === 'string' && (OPS_CORE_ADVISORS as readonly string[]).includes(k);
export const isPlusAdvisor = (k: unknown): k is OpsPlusAdvisor => typeof k === 'string' && (OPS_PLUS_ADVISORS as readonly string[]).includes(k);

/** 没 @ 时按关键词分配；只命中一位才算。诸葛不在表里（他是兜底）。 */
export const OPS_ROUTE_KEYWORDS: Record<Exclude<OpsCoreAdvisor, 'jun'>, string[]> = {
  bian: ['脚本', '选题', '开头', '钩子', '分镜', '拍什么'],
  ip: ['人设', '出镜', '露脸', '口头禅', '形象'],
  grow: ['团购', '定价', '活动', '老客', '复购', '获客', '优惠'],
  copy: ['评论', '回复', '文案', '朋友圈', '标题', '私信'],
};

export const OPS_CADENCES = ['daily', 'confirm_only', 'paused'] as const;
export type OpsCadence = (typeof OPS_CADENCES)[number];

/** 参谋团对话每份开通每天默认条数（运营开关 ops-plan 的 payload.advisorDailyMessages 可改）。 */
export const OPS_CHAT_DAILY_DEFAULT = 50;
/** 生成时一次附几条接话。 */
export const OPS_RELAY_MAX = 2;
