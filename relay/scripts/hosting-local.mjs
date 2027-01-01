// Wrangler cannot mount offline dispatch namespaces. This explicitly tests the production
// dispatcher through a service-binding adapter; it cannot prove Cloudflare's resource limits.
import { build } from "esbuild";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import assert from "node:assert/strict";

const dir = await mkdtemp(join(tmpdir(), "yoke-hosting-local-"));
let child, log = "";
try {
  const bundle = await build({ entryPoints: ["../hosting/src/dispatcher.ts"], external: ["cloudflare:workers"], bundle: true, platform: "neutral", format: "esm", write: false });
  await writeFile(join(dir, "dispatcher.mjs"), bundle.outputFiles[0].text);
  const auth = await build({ entryPoints: ["src/hostingCheck.ts"], bundle: true, platform: "neutral", format: "esm", write: false });
  await writeFile(join(dir, "auth.mjs"), auth.outputFiles[0].text);
  const outbound = await build({ entryPoints: ["../hosting/src/outbound.ts"], bundle: true, platform: "neutral", format: "esm", write: false });
  await writeFile(join(dir, "outbound.mjs"), outbound.outputFiles[0].text);
  await writeFile(join(dir, "entry.mjs"), `import {handle} from './dispatcher.mjs'; export default {fetch(request,env){const u=new URL(request.url);u.hostname=request.headers.get('x-local-host')||u.hostname;u.port='';const headers=new Headers(request.headers);headers.delete('x-local-host');request=new Request(u,new Request(request,{headers}));return handle(request,{...env,DISPATCHER:{get(script,args,options){return {fetch(request){const headers=new Headers(request.headers);headers.set('x-local-script',script);headers.set('x-local-cpu',String(options.limits.cpuMs));headers.set('x-local-subrequests',String(options.limits.subRequests));return env.LOCAL_USER.fetch(new Request(request,{headers}));}};}}},request=>env.YOKE_ACCESS.fetch(request));}};`);
  const grant = "a".repeat(64) + "." + "b".repeat(64);
  await writeFile(join(dir, "access.mjs"), `import {verifyHostingCheck} from "./auth.mjs"; export default {async fetch(request){if(!await verifyHostingCheck(request,"local-only-test-key-not-a-real-secret"))return new Response(null,{status:403});const name=new URL(request.url).pathname.split('/').pop();if(name==='ydp-'+ 'c'.repeat(20))return new Response(null,{status:402});if(name==='ydp-'+ 'd'.repeat(20))return new Response(null,{status:404});if(name!=='ydp-'+ 'b'.repeat(20)&&request.headers.get('x-yoke-preview-grant')!==${JSON.stringify(grant)})return new Response(null,{status:403});if(new URL(request.url).searchParams.get('exchange')==='1')return Response.json({session:${JSON.stringify(grant)}});return Response.json({script:name+'-v'+'f'.repeat(20),tenant:'e'.repeat(20)});}};`);
  await writeFile(join(dir, "user.mjs"), `export default {fetch(request,env){if(new URL(request.url).pathname==='/egress-yoke')return env.EGRESS.fetch('https://relay-staging.yoke.is/api/health');return Response.json({script:request.headers.get('x-local-script'),cpu:request.headers.get('x-local-cpu'),subrequests:request.headers.get('x-local-subrequests'),authorization:request.headers.get('authorization'),grant:request.headers.get('x-yoke-preview-grant'),cookie:request.headers.get('cookie')});}};`);
  const config = (name, main) => `name="${name}"\nmain="${main}"\ncompatibility_date="2026-12-01"\n`;
  await writeFile(join(dir, "main.toml"), config("local-hosting", "entry.mjs") + `[vars]\nCONTENT_DOMAIN="users.example.test"\nLOGIN_ORIGIN="https://relay.example.test"\nCPU_MS="50"\nSUBREQUESTS="50"\nACCESS_CHECK_KEY="local-only-test-key-not-a-real-secret"\n[[services]]\nbinding="YOKE_ACCESS"\nservice="local-access"\n[[services]]\nbinding="LOCAL_USER"\nservice="local-user"\n`);
  await writeFile(join(dir, "access.toml"), config("local-access", "access.mjs"));
  await writeFile(join(dir, "user.toml"), config("local-user", "user.mjs") + `[[services]]\nbinding="EGRESS"\nservice="local-egress"\n`);
  await writeFile(join(dir, "outbound.toml"), config("local-egress", "outbound.mjs"));
  const probe = createServer(); await new Promise(r => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port; await new Promise(r => probe.close(r));
  child = spawn(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state"), ...["main", "access", "user", "outbound"].flatMap(name => ["-c", join(dir, name + ".toml")])], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", c => { log += c; }); child.stderr.on("data", c => { log += c; });
  const request = (letter, path = "/", headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", signal: AbortSignal.timeout(3000), headers: { "x-local-host": `project--ydp-${letter.repeat(20)}.users.example.test`, ...headers } });
  let ready = false;
  for (let n = 0; n < 150; n++) { if (child.exitCode !== null) break; try { if ((await request("a")).status === 403) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 200)); }
  assert(ready, "Wrangler adapter did not start:\n" + log);
  assert.equal((await request("a", "/app.js")).status, 403);
  const boot = await request("a", "/__yoke/access?grant=" + grant);
  assert.equal(boot.status, 303); assert(boot.headers.get("set-cookie").includes("HttpOnly"));
  const allowed = await request("a", "/app.js", { cookie: `own=ok; __Host-yoke-preview=${grant}`, authorization: "Bearer never-forward", "x-yoke-preview-grant": "never-forward" });
  assert.equal(allowed.status, 200);
  const body = await allowed.json();
  assert.equal(body.script, "ydp-" + "a".repeat(20) + "-v" + "f".repeat(20));
  assert.equal(body.cpu, "50"); assert.equal(body.subrequests, "50");
  assert.equal(body.authorization, null); assert.equal(body.grant, null); assert.equal(body.cookie.trim(), "own=ok");
  assert.equal((await request("b")).status, 200);
  assert.equal((await request("b", "/egress-yoke")).status, 403);
  assert.equal((await request("c")).status, 503);
  assert.equal((await request("d")).status, 404);
  console.log("PASS wrangler dev service adapter: private/public routing, secure grant cookie, credential stripping, configured limit arguments, egress deny, paused and taken-down responses. Native namespace limit enforcement remains unverified.");
} finally {
  if (child && child.exitCode === null) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    await Promise.race([new Promise(r => child.once("exit", r)), new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  }
  await rm(dir, { recursive: true, force: true });
}
