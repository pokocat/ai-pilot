// 运营方案 · 按版本快照排「哪天做哪类」（纯函数，不碰库、不用模型）。
// 规则见 docs/OPS_PLAN_SEGMENT2_CONTRACT.md §4.2，测试 test/opsPlan.test.ts 钉住：合计永远等于方案条数。
import type { OpsContentType, OpsPlanVersionSnapshot } from '../../../shared/contracts';
import { OPS_CONTENT_KEYS, OPS_PREP_DAYS } from '../data/opsPlan.js';

/** 最大余数法：把 total 按权重分成整数，合计恰好 = total。余数相同按下标先后。 */
export function apportion(total: number, weights: number[]): number[] {
  const n = weights.length;
  if (!n || total <= 0) return weights.map(() => 0);
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    // 全是 0：平均分（不会出现在合格快照里，兜底保证合计）。
    return apportion(total, weights.map(() => 1));
  }
  const exact = w.map((x) => (x / sum) * total);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) out[order[k].i] += 1;
  return out;
}

/** 阶段内按配比分到五类，并把超出广告上限的部分挪给余数最大的非广告类。 */
export function splitStage(count: number, mix: Record<OpsContentType, number>, adCapPercent: number | null): Record<OpsContentType, number> {
  const weights = OPS_CONTENT_KEYS.map((k) => Number(mix[k] ?? 0));
  const parts = apportion(count, weights);
  const adIdx = OPS_CONTENT_KEYS.indexOf('ad');
  if (adCapPercent != null && adCapPercent >= 0) {
    const cap = Math.floor((adCapPercent / 100) * count);
    const excess = parts[adIdx] - cap;
    if (excess > 0) {
      parts[adIdx] = cap;
      // 多出来的按非广告类的配比再分一次（非广告全是 0 时全给人设）。
      const others = OPS_CONTENT_KEYS.map((_, i) => i).filter((i) => i !== adIdx);
      const ow = others.map((i) => Math.max(0, weights[i]));
      const extra = ow.some((x) => x > 0) ? apportion(excess, ow) : others.map((_, j) => (j === 0 ? excess : 0));
      others.forEach((i, j) => { parts[i] += extra[j]; });
    }
  }
  return Object.fromEntries(OPS_CONTENT_KEYS.map((k, i) => [k, parts[i]])) as Record<OpsContentType, number>;
}

/** 平滑加权轮转：按各类条数交错排出先后，同一类不扎堆。 */
export function interleave(counts: Record<OpsContentType, number>): OpsContentType[] {
  const keys = OPS_CONTENT_KEYS.filter((k) => counts[k] > 0);
  const total = keys.reduce((a, k) => a + counts[k], 0);
  const left = Object.fromEntries(keys.map((k) => [k, counts[k]])) as Record<string, number>;
  const cur = Object.fromEntries(keys.map((k) => [k, 0])) as Record<string, number>;
  const out: OpsContentType[] = [];
  for (let n = 0; n < total; n++) {
    let best: OpsContentType | null = null;
    for (const k of keys) {
      if (left[k] <= 0) continue;
      cur[k] += counts[k];
      if (best === null || cur[k] > cur[best]) best = k;
    }
    cur[best!] -= total;
    left[best!] -= 1;
    out.push(best!);
  }
  return out;
}

/** YYYY-MM-DD 加天数（纯日期运算，不涉及时区）。 */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
  return t.toISOString().slice(0, 10);
}

export interface PlannedTask { date: string; contentType: OpsContentType; stageIndex: number; }
export interface PlannedStage { index: number; name: string; startDate: string; endDate: string; count: number; }

/**
 * 排整个周期。startDate 是第 1 天（北京时间日期）。返回按日期排好的任务，长度恒等于 contentCount。
 */
export function planSchedule(snapshot: Pick<OpsPlanVersionSnapshot, 'stages'>, contentCount: number, startDate: string): { tasks: PlannedTask[]; stages: PlannedStage[] } {
  const stages = snapshot.stages;
  const perStage = apportion(contentCount, stages.map((s) => s.days));
  const tasks: PlannedTask[] = [];
  const out: PlannedStage[] = [];
  let offset = 0;
  stages.forEach((s, idx) => {
    const startDate0 = addDays(startDate, offset);
    const endDate = addDays(startDate, offset + s.days - 1);
    const n = perStage[idx];
    const prep = idx === 0 && s.days > OPS_PREP_DAYS ? OPS_PREP_DAYS : 0;
    const usable = s.days - prep;
    const order = interleave(splitStage(n, s.mix, s.adCapPercent));
    order.forEach((type, i) => {
      const day = prep + Math.floor((i * usable) / n);
      tasks.push({ date: addDays(startDate0, day), contentType: type, stageIndex: idx });
    });
    out.push({ index: idx, name: s.name, startDate: startDate0, endDate, count: n });
    offset += s.days;
  });
  return { tasks, stages: out };
}

/** 由快照推出各阶段的起止日期（读视图用，不依赖任务行）。 */
export function stageRanges(snapshot: Pick<OpsPlanVersionSnapshot, 'stages'>, startDate: string): { startDate: string; endDate: string }[] {
  let offset = 0;
  return snapshot.stages.map((s) => {
    const r = { startDate: addDays(startDate, offset), endDate: addDays(startDate, offset + s.days - 1) };
    offset += s.days;
    return r;
  });
}

// —— 第三段：周、顺延（纯函数） ——

/** 这天所在自然周的周一。 */
export function mondayOf(date: string): string {
  const dow = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(date, -dow);
}

/** 第几周：第 1 周 = 开始日所在的自然周（周一到周日）。 */
export function weekOf(startDate: string, date: string): number {
  return Math.floor((Date.parse(mondayOf(date)) - Date.parse(mondayOf(startDate))) / (7 * 86_400_000)) + 1;
}

/** 第 n 周的周一、周日。 */
export function weekRange(startDate: string, week: number): { startDate: string; endDate: string } {
  const monday = addDays(mondayOf(startDate), (week - 1) * 7);
  return { startDate: monday, endDate: addDays(monday, 6) };
}

export interface SwapCandidate { id: string; date: string; stageIndex: number; material: 'shoot' | 'ai'; open: boolean; swapped: boolean }

/**
 * 没传素材就顺延（契约第三段 §4.3）：shoot 任务和同阶段里、日期在它之后、最近的一条
 * 「ai 素材、还没开始制作」的任务对调日期。找不到返回 null。每条只顺延一次。
 */
export function findSwap(task: SwapCandidate, all: SwapCandidate[]): SwapCandidate | null {
  if (task.material !== 'shoot' || !task.open || task.swapped) return null;
  return all
    .filter((t) => t.id !== task.id && t.stageIndex === task.stageIndex && t.material === 'ai' && t.open && t.date > task.date)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))[0] ?? null;
}
