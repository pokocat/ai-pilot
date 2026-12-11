// 开关缓存与默认值：缓存只存「行的状态」，默认值读出来之后由各调用方自己套。
// 事故（2026-12-12 上线前核对发现）：缓存存的是「套过默认值的布尔」，开关行不存在时，
// 定时任务 ops-plan-topics / ops-plan-swap 以默认 true 读一次，就把 'ops-plan' → true 写进缓存，
// 之后 60 秒内 opsPlanEnabled()（默认 false）也读到 true，运营方案的 46 个接口时开时关。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/db.js';
import { __clearFeatureCache, isFeatureEnabled, setFeatureFlag } from '../src/services/featureFlag.js';
import { opsPlanEnabled } from '../src/services/opsPlanGrant.js';
import { scanOpsTopics } from '../src/services/opsTopics.js';
import { scanOpsSwaps } from '../src/services/opsTaskEvents.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from './helpers.js';

const KEY = '__flag-default-probe';

/** /api/business-profile/* 全部 14 个接口（GET 无 body，其余带空 body）。 */
const BIZ_ROUTES: Array<['GET' | 'POST' | 'PUT' | 'DELETE', string]> = [
  ['GET', '/api/business-profile'],
  ['PUT', '/api/business-profile/items/industry'],
  ['POST', '/api/business-profile/items/industry/confirm'],
  ['DELETE', '/api/business-profile/items/industry'],
  ['POST', '/api/business-profile/memo/x/confirm'],
  ['PUT', '/api/business-profile/memo/x'],
  ['DELETE', '/api/business-profile/memo/x'],
  ['GET', '/api/business-profile/onboarding'],
  ['PUT', '/api/business-profile/onboarding'],
  ['POST', '/api/business-profile/onboarding/skip'],
  ['POST', '/api/business-profile/onboarding/confirm-known'],
  ['POST', '/api/business-profile/onboarding/market-tip/dismiss'],
  ['POST', '/api/business-profile/onboarding/parse-text'],
  ['POST', '/api/business-profile/onboarding/parse-file'],
  // 同一前缀下、写在 opsPlan.ts 里的三个（原本就挂开关，这里一并钉住）
  ['GET', '/api/business-profile/diagnosis'],
  ['POST', '/api/business-profile/diagnosis'],
  ['POST', '/api/business-profile/plan-rank'],
];

describe('开关缓存：默认值不进缓存', () => {
  before(async () => { await getApp(); await cleanBusiness(); await seedBaseline(); });
  beforeEach(async () => {
    await prisma.featureFlag.deleteMany({ where: { id: { in: [KEY, 'ops-plan'] } } });
    __clearFeatureCache();
  });
  after(async () => { await prisma.featureFlag.deleteMany({ where: { id: KEY } }); __clearFeatureCache(); await closeApp(); });

  test('无行时先以默认 true 读，再以默认 false 读，结果必须是 false（反过来同理）', async () => {
    assert.equal(await isFeatureEnabled(KEY, true), true);
    assert.equal(await isFeatureEnabled(KEY, false), false, '默认 true 的读不能把 true 留给默认 false 的读');
    assert.equal(await isFeatureEnabled(KEY), true, '不传默认值仍是 true');
    __clearFeatureCache();
    assert.equal(await isFeatureEnabled(KEY, false), false);
    assert.equal(await isFeatureEnabled(KEY, true), true, '默认 false 的读不能把 false 留给默认 true 的读');
  });

  test('有行时以行为准，和默认值无关；setFeatureFlag 立即生效', async () => {
    await setFeatureFlag(KEY, false);
    assert.equal(await isFeatureEnabled(KEY, true), false);
    assert.equal(await isFeatureEnabled(KEY, false), false);
    await setFeatureFlag(KEY, true);
    assert.equal(await isFeatureEnabled(KEY, false), true);
    assert.equal(await isFeatureEnabled(KEY, true), true);
  });

  test('复现：ops-plan 无行时跑两个定时任务，运营方案接口不能因此被打开', async () => {
    const token = await login(uniquePhone(), '开关缓存用户');
    // 线上是谁先读谁定这 60 秒：这里让定时任务先读（清掉 login 过程中可能留下的缓存）。
    __clearFeatureCache();
    assert.equal(await scanOpsTopics(), 0);
    assert.equal(await scanOpsSwaps(), 0);
    assert.equal(await opsPlanEnabled(), false, '定时任务读过之后，运营方案仍是关');
    const r = await api('GET', '/api/ops-plan/current', { token });
    assert.equal(r.status, 404, JSON.stringify(r.body));
    assert.equal(r.body.code, 'OPS_PLAN_DISABLED');
  });

  test('ops-plan 关着（无行、或 enabled=false）：/api/business-profile/* 全部 404', async () => {
    const token = await login(uniquePhone(), '企业资料用户');
    for (const state of ['无行', 'enabled=false'] as const) {
      if (state === 'enabled=false') await setFeatureFlag('ops-plan', false);
      for (const [m, u] of BIZ_ROUTES) {
        const r = await api(m, u, { token, body: m === 'GET' || m === 'DELETE' ? undefined : {} });
        assert.equal(r.status, 404, `${state} ${m} ${u}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.code, 'OPS_PLAN_DISABLED', `${state} ${m} ${u}`);
      }
    }
  });
});
