// 测试用：故意不兼容的流程代码（第一步先睡一下，再做原来的事）。拿在跑的流程历史重放它，应该报不确定性错误。
import { sleep } from '@temporalio/workflow';

export async function advisorChat(): Promise<void> { await sleep(1); }
export async function advisorTask(): Promise<void> { await sleep(1); }
export async function advisorDailyStart(): Promise<void> { await sleep(1); }
