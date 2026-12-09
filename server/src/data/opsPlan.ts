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
