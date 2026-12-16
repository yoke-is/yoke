// Exercise the exact uploaded Worker with local assets and a fake membership service.
import { build } from "esbuild";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import assert from "node:assert/strict";

const dir = await mkdtemp(join(tmpdir(), "yoke-preview-access-"));
let child;
let log = "";
try {
  const bundle = await build({ entryPoints: ["src/deploy.ts"], bundle: true, platform: "neutral", format: "esm", write: false, loader: { ".svg": "text", ".html": "text" }, plugins: [{ name: "sign-in-text", setup(b) { b.onLoad({ filter: /(?:sign-in-client|preview-open-client)\.js$/ }, async args => ({ contents: await readFile(args.path, "utf8"), loader: "text" })); } }] });
  const { WORKER } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
  await writeFile(join(dir, "preview.mjs"), WORKER);
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "assets/index.html"), "<h1>Local protected preview</h1>");
  await writeFile(join(dir, "assets/app.js"), "console.log('asset reached')");
  // Only this fixture chooses a policy by path; production gets its identity from a binding.
  await writeFile(join(dir, "entry.mjs"), `import preview from './preview.mjs'; export default { fetch(request, env) { const u = new URL(request.url); const mode = u.pathname.split('/')[1]; if (mode === 'public' || mode === 'outage') { env = {...env, YOKE_PREVIEW: mode}; u.pathname = u.pathname.slice(mode.length + 1) || '/'; request = new Request(u, request); } return preview.fetch(request, env); } };`);
  const grant = "a".repeat(64) + "." + "b".repeat(64);
  const session = "c".repeat(64) + "." + "d".repeat(64);
  await writeFile(join(dir, "access.mjs"), `export default { fetch(request) { const u=new URL(request.url),p=u.pathname,token=request.headers.get('x-yoke-preview-grant'); if(p.endsWith('/outage'))return new Response(null,{status:503}); if(u.searchParams.get('exchange')==='1')return token===${JSON.stringify(grant)}?Response.json({ok:true,session:${JSON.stringify(session)},expires_in:28800}):new Response(null,{status:403}); return p.endsWith('/public')||token===${JSON.stringify(session)}?Response.json({ok:true}):new Response(null,{status:403}); } };`);
  await writeFile(join(dir, "preview.toml"), `name="local-preview"\nmain="entry.mjs"\ncompatibility_date="2026-12-01"\n[vars]\nYOKE_PREVIEW="ydp-00000000000000000000"\n[assets]\ndirectory="assets"\nbinding="ASSETS"\nrun_worker_first=true\n[[services]]\nbinding="YOKE_ACCESS"\nservice="local-access"\n`);
  await writeFile(join(dir, "access.toml"), `name="local-access"\nmain="access.mjs"\ncompatibility_date="2026-12-01"\n`);
  const probe = createServer(); await new Promise(r => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port; await new Promise(r => probe.close(r));
  child = spawn(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state"), "-c", join(dir, "preview.toml"), "-c", join(dir, "access.toml")], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", c => { log += c; }); child.stderr.on("data", c => { log += c; });
  const base = `http://127.0.0.1:${port}`;
  const request = (path, init) => fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(3000), ...init });
  let ready = false;
  for (let n = 0; n < 150; n++) { if (child.exitCode !== null) break; try { if ((await request("/")).status === 403) { ready = true; break; } } catch {} await new Promise(r => setTimeout(r, 200)); }
  assert(ready, "Wrangler did not start:\n" + log);
  for (const path of ["/", "/app.js", "/missing", "/outage/app.js"]) assert.equal((await request(path)).status, 403, path);
  assert.equal((await request("/__yoke/access?grant=forged")).status, 403);
  const deniedPage = await (await request("/settings/profile?tab=security")).text();
  assert(deniedPage.includes("#return=" + encodeURIComponent("/settings/profile?tab=security")));
  const opened = await request("/__yoke/access?grant=" + grant + "&return=" + encodeURIComponent("/settings/profile?tab=security"));
  assert.equal(opened.status, 303); assert.equal(opened.headers.get("location"), "/settings/profile?tab=security");
  assert.equal(opened.headers.get("referrer-policy"), "no-referrer");
  const cookie = opened.headers.get("set-cookie");
  for (const flag of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=28800"]) assert(cookie.includes(flag), flag);
  assert(cookie.includes(session)); assert(!cookie.includes(grant));
  for (const path of ["//evil.example", "/.//evil.example", "/a/..//evil.example"]) {
    const refusedReturn = await request("/__yoke/access?grant=" + grant + "&return=" + encodeURIComponent(path));
    assert.equal(refusedReturn.headers.get("location"), "/");
  }
  const permitted = await request("/app.js", { headers: { cookie: cookie.split(";")[0] } });
  assert.equal(permitted.status, 200); assert.equal(permitted.headers.get("cache-control"), "private, no-store");
  assert((await permitted.text()).includes("asset reached"));
  assert.equal((await request("/public/app.js")).status, 200);
  assert.equal((await request("/public/")).status, 200);
  assert.equal((await request("/app.js")).status, 403, "an authenticated request never warms a public cache");
  console.log("PASS wrangler dev: denied HTML/assets/missing/outage; rejected forged grant; secure cookie; granted assets; public HTML/assets; no cache bypass");
} finally {
  if (child && child.exitCode === null) {
    process.kill(-child.pid, "SIGTERM");
    await Promise.race([new Promise(r => child.once("exit", r)), new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  }
  await rm(dir, { recursive: true, force: true });
}
