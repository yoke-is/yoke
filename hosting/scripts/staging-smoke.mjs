// Real namespace test with an explicitly simulated membership decision. It never configures
// the relay or production namespace. The temporary dispatcher is protected by a random key.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { credentials, stagingNamespace, api, STAGING_NAMESPACE } from './namespace.mjs';

if (process.argv[2] !== '--run') {
  console.log('Plan: check/create only yoke-user-staging; deploy uniquely named probe Workers; exercise real dispatch/limits/outbound; delete every probe. Membership is simulated, not a Clerk end-to-end proof.');
  console.log('Run with CLOUDFLARE_ACCOUNT_ID (the hosting account) and CLOUDFLARE_API_TOKEN: node hosting/scripts/staging-smoke.mjs --run [evidence.json]');
  process.exit(0);
}
const auth = credentials(), id = randomBytes(5).toString('hex');
const gate = randomBytes(32).toString('hex'), grant = randomBytes(32).toString('hex') + '.' + randomBytes(32).toString('hex');
const root = fileURLToPath(new URL('../../', import.meta.url));
const dispatcher = `yoke-probe-${id}`, outbound = `${dispatcher}-egress`;
const names = [0, 1, 2].map(() => 'ydp-' + randomBytes(10).toString('hex'));
const scripts = names.map(name => name + '-v' + randomBytes(10).toString('hex'));
const dir = await mkdtemp(join(tmpdir(), 'yoke-namespace-probe-'));
const output = resolve(process.argv[3] ?? join(tmpdir(), 'yoke-staging-namespace-evidence.json'));
const created = [], results = { namespace: STAGING_NAMESPACE, at: new Date().toISOString(), membership: 'simulated', checks: {}, cleanup: [] };
const safe = text => [auth.token, auth.account, gate, grant].reduce((s, secret) => s.replaceAll(secret, '[redacted]'), String(text));
let failure, credentialFailure = false;
async function remember(path) {
  if (!created.includes(path)) created.push(path);
  await writeFile(output, JSON.stringify({ ...results, ok: false, pending: created, recovery: 'Delete these probe paths with injected credentials after an interrupted run.' }, null, 2) + '\n');
}

function wrangler(config) {
  const result = spawnSync(process.execPath, [join(root, 'relay/node_modules/wrangler/bin/wrangler.js'), 'deploy', '--config', config, '--env', ''], {
    cwd: root, encoding: 'utf8', timeout: 120000, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(dir, 'wrangler.log') },
  });
  if (result.status !== 0) throw Error('Probe deployment refused: ' + safe((result.stderr || '') + (result.stdout || '')).slice(-2000));
  return result.stdout;
}
async function uploadScript(script, number) {
  const path = `dispatch/namespaces/${STAGING_NAMESPACE}/scripts/${script}`;
  const form = new FormData();
  form.append('metadata', JSON.stringify({ main_module: 'index.js', compatibility_date: '2026-12-01', bindings: [] }));
  form.append('index.js', new Blob([`export default { async fetch(request,env) {
    const path=new URL(request.url).pathname;
    if(path==='/cpu'){while(true){}}
    if(path==='/egress')return fetch('https://relay-staging.yoke.is/api/health');
    if(path==='/subrequests'){let count=0;try{for(;count<10;count++)await fetch('https://yoke.is/api/health');}catch{}return Response.json({count});}
    if(path.startsWith('/cache-')){try{const key='https://cache.example.test/${id}';if(path==='/cache-put')await caches.default.put(key,new Response('first'));const found=await caches.default.match(key);return Response.json({value:found?await found.text():null});}catch{return Response.json({cache:'unavailable'});}}
    return Response.json({worker:${number},cf:request.cf!==undefined,bindings:Object.keys(env),authorization:request.headers.get('authorization'),grant:request.headers.get('x-yoke-preview-grant'),cookie:request.headers.get('cookie')});
  }};`], { type: 'application/javascript+module' }), 'index.js');
  await remember(path);
  await api(auth, path, { method: 'PUT', body: form });
}

try {
  results.setup = await stagingNamespace(auth, true);
  for (let n = 0; n < 2; n++) await uploadScript(scripts[n], n);
  const { build } = createRequire(join(root, 'relay/package.json'))('esbuild');
  const compiled = await build({ entryPoints: [join(root, 'relay/src/deploy.ts')], bundle: true, platform: 'neutral', format: 'esm', write: false, loader: { '.svg': 'text', '.html': 'text' }, plugins: [{ name: 'sign-in-text', setup(b) { b.onLoad({ filter: /(?:sign-in-client|preview-open-client)\.js$/ }, async args => ({ contents: await (await import('node:fs/promises')).readFile(args.path, 'utf8'), loader: 'text' })); } }] });
  const { upload, parseBundle } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
  const bundle = await parseBundle({ files: [{ path: '/index.html', data: Buffer.from('<h1>Real namespaced asset</h1>').toString('base64') }] });
  assert.ok(bundle.files);
  const made = { worker: false };
  const canonical = await upload({ CLOUDFLARE_ACCOUNT_ID: auth.account, CLOUDFLARE_DEPLOY_TOKEN: auth.token, DEPLOY_DISPATCH_NAMESPACE: STAGING_NAMESPACE, DEPLOY_CONTENT_DOMAIN: 'yoke-site.com', DEPLOY_HOST_SUFFIX: '--staging', DEPLOY_HOSTING_CHECK_KEY: 'probe-only-not-a-real-service-secret', DEPLOY_ACCESS_SERVICE: 'unused-for-namespace', DEPLOY_LOGIN_ORIGIN: 'https://relay-staging.yoke.is', DEPLOY_METERS: { idFromName: name => name, get: () => ({ namespacePending: async script => { await remember(`dispatch/namespaces/${STAGING_NAMESPACE}/scripts/${script}`); } }) } }, names[2], bundle.files, made, { user: 'user_probe_' + id, project: 'probe' });
  scripts[2] = made.script;
  assert.equal(canonical, `https://probe--${names[2]}--staging.yoke-site.com`);
  results.checks.static_upload = true; results.checks.canonical_staging_hostname = true;
  await writeFile(join(dir, 'egress.ts'), `export {default} from ${JSON.stringify(join(root, 'hosting/src/outbound.ts'))};`);
  await writeFile(join(dir, 'egress.toml'), `name=${JSON.stringify(outbound)}\nmain="egress.ts"\ncompatibility_date="2026-12-01"\nworkers_dev=false\nvars={BLOCKED_HOSTS="yoke-site.com"}\n`);
  await remember(`scripts/${outbound}`); wrangler(join(dir, 'egress.toml'));
  await writeFile(join(dir, 'dispatcher.ts'), `import {handle,previewName} from ${JSON.stringify(join(root, 'hosting/src/dispatcher.ts'))};
    import {verifyHostingCheck} from ${JSON.stringify(join(root, 'relay/src/hostingCheck.ts'))};
    export default {async fetch(request,env){
      if(request.headers.get('x-probe-key')!==env.PROBE_KEY)return new Response(null,{status:403});
      const original=new URL(request.url),selected=original.searchParams.get('project'),n=selected==='2'?2:selected==='1'?1:0;
      const names=${JSON.stringify(names)},scripts=${JSON.stringify(scripts)};
      const url=new URL('https://project--'+names[n]+'--staging.yoke-site.com'+original.pathname+original.search);
      url.searchParams.delete('project');
      if(!previewName(url.hostname,env.CONTENT_DOMAIN,env.HOST_SUFFIX))return Response.json({error:'probe hostname mismatch',host:url.hostname,domain:env.CONTENT_DOMAIN,suffix:env.HOST_SUFFIX},{status:404});
      return handle(new Request(url,request),env,async check=>{
        if(!await verifyHostingCheck(check,env.ACCESS_CHECK_KEY))return new Response(null,{status:403});
        if(n===0&&check.headers.get('x-yoke-preview-grant')!==env.PROBE_GRANT)return new Response(null,{status:403});
        if(new URL(check.url).searchParams.get('exchange')==='1')return Response.json({session:env.PROBE_GRANT});
        return Response.json({script:scripts[n],tenant:'a'.repeat(20)});
      });
    }};`);
  await writeFile(join(dir, 'dispatcher.toml'), `name=${JSON.stringify(dispatcher)}\nmain="dispatcher.ts"\ncompatibility_date="2026-12-01"\nworkers_dev=true\n[vars]\nCONTENT_DOMAIN="yoke-site.com"\nHOST_SUFFIX="--staging"\nLOGIN_ORIGIN="https://relay-staging.yoke.is"\nCPU_MS="5"\nSUBREQUESTS="3"\nACCESS_CHECK_KEY="local-probe-only-proof-key-not-a-real-relay-key"\nPROBE_KEY=${JSON.stringify(gate)}\nPROBE_GRANT=${JSON.stringify(grant)}\n[[dispatch_namespaces]]\nbinding="DISPATCHER"\nnamespace="${STAGING_NAMESPACE}"\n[dispatch_namespaces.outbound]\nservice=${JSON.stringify(outbound)}\nparameters=["tenant"]\n`);
  await remember(`scripts/${dispatcher}`);
  const deployed = wrangler(join(dir, 'dispatcher.toml'));
  const settings=await api(auth, `scripts/${dispatcher}/settings`);
  assert.equal(settings.bindings.find(b=>b.name==='HOST_SUFFIX')?.text, '--staging');
  const origin = deployed.match(new RegExp(`https://${dispatcher}\\.[a-z0-9-]+\\.workers\\.dev`))?.[0];
  if (!origin) throw Error('No probe endpoint returned.');
  const request = (path, headers = {}) => fetch(origin + path, { headers: { 'x-probe-key': gate, ...headers }, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  // The public probe URL must still refuse anyone without its temporary test key.
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await request('/info?project=1');
      if (response.status === 200 && (await response.json()).worker === 1) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  assert.ok(ready, 'Probe did not propagate.');
  let ungatedStatus;
  for (let attempt = 0; attempt < 20; attempt++) {
    ungatedStatus = (await fetch(origin)).status;
    if (ungatedStatus !== 404) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  assert.equal(ungatedStatus, 403);
  const denied = await request('/info');
  if(denied.status!==403)throw Error('Unexpected gated probe response '+denied.status+': '+await denied.text());
  results.checks.permissioned_denied = true;
  const bootstrap = await request('/__yoke/access?grant=' + grant);
  assert.equal(bootstrap.status, 303);
  const cookie = bootstrap.headers.get('set-cookie')?.split(';')[0]; assert.ok(cookie);
  const info = await request('/info', { cookie, authorization: 'Bearer test-never-forward', 'x-yoke-preview-grant': 'test-never-forward' });
  assert.equal(info.status, 200);
  const data = await info.json();
  assert.equal(data.worker, 0); assert.equal(data.cf, false); assert.deepEqual(data.bindings, []);
  assert.equal(data.authorization, null); assert.equal(data.grant, null); assert.equal(data.cookie, null);
  results.checks.untrusted_request = true; results.checks.credentials_stripped = true;
  assert.equal((await request('/info?project=1')).status, 200); results.checks.public_dispatched = true;
  const asset = await request('/?project=2'); assert.equal(asset.status, 200);
  assert.ok((await asset.text()).includes('Real namespaced asset')); results.checks.static_asset_served = true;
  assert.equal((await request('/egress?project=1')).status, 403); results.checks.outbound_blocked = true;
  const subrequests = await (await request('/subrequests?project=1')).json();
  assert.equal(subrequests.count, 3); results.checks.subrequest_limit = subrequests.count;
  const cpu = await request('/cpu?project=1'); assert.ok(cpu.status >= 500); results.checks.cpu_burn_terminated = cpu.status;
  const cached = await (await request('/cache-put', { cookie })).json();
  if (cached.cache === 'unavailable') results.checks.cache_isolation = 'unverified: Cache API unavailable in this probe';
  else {
    assert.equal(cached.value, 'first');
    const other = await (await request('/cache-read?project=1')).json(); assert.equal(other.value, null);
    results.checks.cache_isolation = true;
  }
  const host = new URL(origin).hostname.split('.').slice(1).join('.');
  assert.equal((await fetch('https://' + scripts[0] + '.' + host)).status, 404); results.checks.no_direct_worker_route = true;
  console.log('PASS real staging namespace: dispatch, private/public gate fixture, credential stripping, untrusted features, outbound denial and resource limits.');
} catch (error) { failure = safe(error.message); credentialFailure = [401, 403].includes(error.status); }
finally {
  for (const path of created.reverse()) {
    if (credentialFailure) { results.cleanup.push({ path, removed: false, reason: 'credential failure; no retry' }); continue; }
    try { await api(auth, path + '?force=true', { method: 'DELETE' }); results.cleanup.push({ path, removed: true }); }
    catch (error) { if (error.status === 404) results.cleanup.push({ path, removed: true }); else { results.cleanup.push({ path, removed: false }); failure ??= 'Probe cleanup failed; inspect retained probe names.'; } }
  }
  await rm(dir, { recursive: true, force: true });
  results.ok = !failure; if (failure) results.error = failure;
  await writeFile(output, JSON.stringify(results, null, 2) + '\n');
  console.log('Evidence saved:', output);
}
if (failure) { console.error(failure); process.exitCode = 1; }
