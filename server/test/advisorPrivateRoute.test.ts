import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, closeApp } from './helpers.js';
import { prisma } from '../src/db.js';
import { ADVISOR_DEEPSEEK_REF } from '../src/services/aiCredentialStorage.js';
import { __wipeAiV2 } from '../src/services/aiV2Admin.js';
import { resolveRoute } from '../src/services/aiRoutes.js';

test('后台新建参谋私有引用 → 切换主路由 → 拦下改址及跨用途 → 缺少私有环境时停用', async () => {
  process.env.ADMIN_TOKEN = 'test-admin-token';
  const secret = 'local-only-test-credential';
  process.env.JUNSHI_ADVISOR_DEEPSEEK_API_KEY = secret;
  try {
    await __wipeAiV2();
    const added = await api('POST', '/api/admin/ai-endpoints', { body: {
      label: '参谋专用', provider: 'openai', baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash', apiKey: ADVISOR_DEEPSEEK_REF,
    } });
    assert.equal(added.status, 200);
    const id = added.body.id;
    assert.equal((await api('POST', '/api/admin/ai-routes/advisor/primary/' + id)).status, 200);
    assert.equal((await resolveRoute('advisor', true))?.endpoints[0]?.apiKey, secret);
    assert.equal((await prisma.aiCredential.findFirstOrThrow()).apiKey, ADVISOR_DEEPSEEK_REF);
    const view = await api('GET', '/api/admin/ai-v2');
    assert.equal(view.status, 200);
    assert.equal(JSON.stringify(view.body).includes(secret), false);
    assert.equal((await api('PATCH', '/api/admin/ai-endpoints/' + id, {
      body: { baseUrl: 'https://example.invalid/v1' },
    })).status, 409);
    assert.equal((await api('POST', '/api/admin/ai-routes/chat/primary/' + id)).status, 409);
    assert.equal(await resolveRoute('chat', true), null);
    delete process.env.JUNSHI_ADVISOR_DEEPSEEK_API_KEY;
    assert.equal(await resolveRoute('advisor', true), null);
  } finally {
    delete process.env.JUNSHI_ADVISOR_DEEPSEEK_API_KEY;
    await __wipeAiV2();
    await closeApp();
  }
});
