import { pathToFileURL } from 'node:url';

export const STAGING_NAMESPACE = 'yoke-user-staging';

export function credentials(env = process.env) {
  const account = env.CLOUDFLARE_ACCOUNT_ID, token = env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/.test(account ?? '') || !token) throw Error('Inject the separate hosting account and token as CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.');
  return { account, token };
}

/** Only fixed Cloudflare API paths enter this helper. Errors never include account or token. */
export async function api(auth, path, init = {}, transport = fetch) {
  let response;
  try {
    response = await transport(`https://api.cloudflare.com/client/v4/accounts/${auth.account}/workers/${path}`, {
      ...init, headers: { ...init.headers, authorization: `Bearer ${auth.token}` }, signal: AbortSignal.timeout(30000),
    });
  } catch { throw Error('Cloudflare request could not complete.'); }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const error = Error(`Cloudflare HTTP ${response.status}; codes ${(body?.errors ?? []).map(e => Number(e.code)).join(',')}`);
    error.status = response.status; throw error;
  }
  return body.result;
}

/** Idempotent staging-only setup. Existing namespaces are never deleted or reconfigured. */
export async function stagingNamespace(auth, create = false, transport = fetch) {
  const path = `dispatch/namespaces/${STAGING_NAMESPACE}`;
  let namespace;
  try { namespace = await api(auth, path, {}, transport); }
  catch (error) {
    if (error.status !== 404 || !create) throw error;
    namespace = await api(auth, 'dispatch/namespaces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: STAGING_NAMESPACE, trusted_workers: false }) }, transport);
  }
  if (namespace?.namespace_name !== STAGING_NAMESPACE || namespace.trusted_workers === true) throw Error('Staging namespace identity or untrusted mode is not acceptable.');
  return { name: STAGING_NAMESPACE, scripts: namespace.script_count ?? null, mode: namespace.trusted_workers === false ? 'untrusted' : 'verify by invocation' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const action = process.argv[2] ?? '--plan';
  if (action === '--plan') console.log(JSON.stringify({ namespace: STAGING_NAMESPACE, trusted_workers: false, dispatcher: 'yoke-hosting-staging', outbound: 'yoke-hosting-outbound-staging', content_domain: 'yoke-site.com', host_suffix: '--staging', credentials: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'], apply: 'node hosting/scripts/namespace.mjs --apply' }, null, 2));
  else if (['--check', '--apply'].includes(action)) {
    try { console.log(JSON.stringify(await stagingNamespace(credentials(), action === '--apply'))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  } else { console.error('usage: namespace.mjs --plan|--check|--apply'); process.exitCode = 64; }
}
