// 参谋建议的有效性：说的那件事已经变了，或放了太久，就不能再确认，也不算进「待你确认」。
// 只在读和确认的时候算，不改原消息：换选题的那条后来又退回排期，建议照样能用。
import type { OpsPlanGrant } from '@prisma/client';
import type { OpsChatAction } from '../../../shared/contracts';
import { dateKey, now } from './clock.js';
import { grantTasks, isOpen } from './opsPlanGrant.js';
import { weekOf } from './opsSchedule.js';
import { weekReviewView } from './opsWeekly.js';

/** 一条建议最多放几天。 */
export const ACTION_DAYS = 7;

/** 给一批建议，返回其中已经失效的（按对象认）。没做成的（failed）也算：不能再重试。 */
export async function expiredActions(row: OpsPlanGrant, list: { at: Date | string; action: OpsChatAction | null | undefined }[]): Promise<Set<OpsChatAction>> {
  const out = new Set<OpsChatAction>();
  const open = list.filter((x): x is { at: Date | string; action: OpsChatAction } => !!x.action && x.action.mode === 'confirm' && (x.action.state === 'pending' || x.action.state === 'failed'));
  if (!open.length) return out;
  const t = now();
  const over = row.status !== 'active' || !row.startAt || (row.endAt != null && row.endAt <= t);
  const { rows, tasks } = over ? { rows: [], tasks: [] } : await grantTasks(row);
  const week = row.startAt ? weekOf(dateKey(row.startAt), dateKey(t)) : 0;
  const applied = new Map<number, boolean>();
  for (const { at, action } of open) {
    const p = action.params as { taskId?: string; week?: number };
    let gone = over || t.getTime() - new Date(at).getTime() > ACTION_DAYS * 86_400_000;
    if (!gone && action.type === 'retopic') { const o = rows.find((r) => r.id === p.taskId); gone = !o || !isOpen(o); }
    if (!gone && action.type === 'revise') { const o = tasks.find((x) => x.id === p.taskId); gone = !o || o.status === 'published'; }
    if (!gone && action.type === 'apply_week') {
      const w = Number(p.week);
      if (!applied.has(w)) {
        const v = await weekReviewView({ id: row.userId!, tenantId: row.tenantId! }, row.id, String(w)).catch(() => null);
        const done = new Set(v?.applied.map((a) => a.adjustmentId) ?? []);
        applied.set(w, !(v?.adjustments ?? []).some((a) => !done.has(a.id)));
      }
      // 调的是下一周：那一周都过完了，采纳也没用
      gone = week > w + 1 || applied.get(w)!;
    }
    if (gone) out.add(action);
  }
  return out;
}
