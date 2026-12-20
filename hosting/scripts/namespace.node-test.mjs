import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stagingNamespace, credentials } from './namespace.mjs';
const auth = { account: 'a'.repeat(32), token: 'test-only' };
const ok = result => Response.json({ success: true, result });

test('an existing staging namespace needs no write and never selects production', async () => {
  const calls = [];
  const result = await stagingNamespace(auth, true, async (url, init) => {
    calls.push({ url, init }); return ok({ namespace_name: 'yoke-user-staging', script_count: 0 });
  });
  assert.equal(result.mode, 'verify by invocation'); assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/dispatch/namespaces/yoke-user-staging')); assert.equal(calls[0].init.method, undefined);
});
test('creates only missing staging in untrusted mode', async () => {
  const calls = [];
  await stagingNamespace(auth, true, async (url, init) => {
    calls.push({ url, init });
    return calls.length === 1 ? Response.json({ success: false }, { status: 404 }) : ok({ namespace_name: 'yoke-user-staging', trusted_workers: false });
  });
  assert.equal(calls.length, 2); assert.equal(calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].init.body), { name: 'yoke-user-staging', trusted_workers: false });
});
test('credential failures stop without creating, exposing credentials or trying another account', async () => {
  let calls = 0;
  await assert.rejects(stagingNamespace(auth, true, async () => { calls++; return Response.json({ success: false, errors: [{ code: 10000, message: auth.token }] }, { status: 403 }); }), error => !error.message.includes(auth.token) && !error.message.includes(auth.account));
  assert.equal(calls, 1);
  assert.throws(() => credentials({ CLOUDFLARE_ACCOUNT_ID: '../other', CLOUDFLARE_API_TOKEN: 'test' }));
});
test('check-only does not create, and trusted namespaces are refused', async () => {
  let calls = 0;
  await assert.rejects(stagingNamespace(auth, false, async () => { calls++; return Response.json({ success: false }, { status: 404 }); }));
  assert.equal(calls, 1);
  await assert.rejects(stagingNamespace(auth, true, async () => ok({ namespace_name: 'yoke-user-staging', trusted_workers: true })));
});
