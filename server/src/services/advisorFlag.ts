// 参谋运行时的开关与上限（docs/agents/08-backend.md §8.5）。不引用 Temporal：军师接口进程和 advisor/ worker 都用它。
// 行缺失 = 关；开着也只有 payload.grants 名单里的开通走新运行时，名单外照旧走老的参谋团对话。
import { featureFlagPayload, isFeatureEnabled } from './featureFlag.js';
import { ADVISOR_DEFAULTS, ADVISOR_FLAG, type AdvisorLimits } from '../data/advisorRuntime.js';

interface Payload extends Partial<Record<keyof AdvisorLimits, unknown>> { grants?: unknown }

async function payloadOf(): Promise<Payload> {
  return ((await featureFlagPayload(ADVISOR_FLAG)) ?? {}) as Payload;
}

/** 名单里的开通 id（开关关着时为空）。 */
export async function advisorGrantList(): Promise<string[]> {
  if (!(await isFeatureEnabled(ADVISOR_FLAG, false))) return [];
  const g = (await payloadOf()).grants;
  return Array.isArray(g) ? g.filter((x): x is string => typeof x === 'string' && !!x) : [];
}

export async function advisorEnabledFor(grantId: string): Promise<boolean> {
  return (await advisorGrantList()).includes(grantId);
}

/** 上限：payload 里给了正整数就用，否则用默认值（ADVISOR_DEFAULTS）。 */
export async function advisorLimits(): Promise<AdvisorLimits> {
  const p = await payloadOf();
  const out = { ...ADVISOR_DEFAULTS } as AdvisorLimits;
  for (const k of Object.keys(ADVISOR_DEFAULTS) as (keyof AdvisorLimits)[]) {
    const n = Number(p[k]);
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}
