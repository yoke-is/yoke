// A real browser on a private hosted page: may it be installed, under which name, with which icon, and
// does it open and stay signed in from there? Runs the production dispatcher in local Wrangler with
// stand-ins for the relay and the page. It can't show what Safari does on an iPhone.
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import assert from "node:assert/strict";

const dir = await mkdtemp(join(tmpdir(), "yoke-install-local-"));
const grant = "a".repeat(64) + "." + "b".repeat(64), key = "local-only-test-key-not-a-real-secret";
const PLAIN = "ydp-" + "a".repeat(20), OWN = "ydp-" + "b".repeat(20), DRAWN = "ydp-" + "c".repeat(20);
let child, browser, log = "";
try {
  for (const [from, to] of [["../hosting/src/dispatcher.ts", "dispatcher.mjs"], ["src/hostingCheck.ts", "auth.mjs"]]) {
    const out = await build({ entryPoints: [from], external: ["cloudflare:workers"], bundle: true, platform: "neutral", format: "esm", write: false });
    await writeFile(join(dir, to), out.outputFiles[0].text);
  }
  await writeFile(join(dir, "entry.mjs"), `import { handle } from "./dispatcher.mjs";
export default { fetch(request, env) {
  return handle(request, { ...env, DISPATCHER: { get: (script) => ({ fetch: (r) => { const headers = new Headers(r.headers); headers.set("x-local-script", script); return env.PAGE.fetch(new Request(r, { headers })); } }) } }, (r) => env.RELAY.fetch(r));
} };`);
  await writeFile(join(dir, "relay.mjs"), `import { verifyHostingCheck } from "./auth.mjs";
export default { async fetch(request) {
  if (!await verifyHostingCheck(request, ${JSON.stringify(key)})) return new Response(null, { status: 500 });
  const url = new URL(request.url), name = url.pathname.split("/").pop();
  if (request.headers.get("x-yoke-preview-grant") !== ${JSON.stringify(grant)}) return new Response(null, { status: 403 });
  if (url.searchParams.has("exchange")) return Response.json({ session: ${JSON.stringify(grant)} });
  return Response.json({ script: name + "-v" + "f".repeat(20), tenant: "e".repeat(20), ...(url.searchParams.has("keep") ? { kept: 2592000 } : {}) });
} };`);
  // A 192 px PNG of one colour, made here so that the browser has a real one to read.
  await writeFile(join(dir, "page.mjs"), `const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
const chunk = (type, data) => { const body = new Uint8Array(4 + data.length); body.set(new TextEncoder().encode(type)); body.set(data, 4); const out = new Uint8Array(body.length + 8), v = new DataView(out.buffer); v.setUint32(0, data.length); out.set(body, 4); v.setUint32(body.length + 4, crc(body)); return out; };
const png = async () => { const n = 192, head = new Uint8Array(13), v = new DataView(head.buffer); v.setUint32(0, n); v.setUint32(4, n); head.set([8, 2, 0, 0, 0], 8);
  const rows = new Uint8Array(n * (1 + n * 3)).map((_, i) => i % (1 + n * 3) ? 120 : 0);
  const data = new Uint8Array(await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", data), chunk("IEND", new Uint8Array())], { type: "image/png" }); };
export default { async fetch(request) {
  const { pathname } = new URL(request.url), script = request.headers.get("x-local-script");
  if (pathname === "/icon.png") return new Response(await png(), { headers: { "content-type": "image/png" } });
  if (pathname === "/app/manifest.json") return new Response(JSON.stringify({ name: "Own name", start_url: "deck", scope: "/app/", display: "standalone", icons: [{ src: "/icon.png", sizes: "192x192", type: "image/png" }] }), { headers: { "content-type": "application/json" } });
  const head = script.startsWith(${JSON.stringify(OWN)}) ? '<link rel="manifest" href="/app/manifest.json">' : script.startsWith(${JSON.stringify(DRAWN)}) ? '<title>Drawn</title><link rel="icon" sizes="192x192" type="image/png" href="/icon.png">' : "<title>Words &amp; Verbs</title>";
  return new Response("<!doctype html><html><head>" + head + "</head><body><h1>" + pathname + "</h1></body></html>", { headers: { "content-type": "text/html" } });
} };`);
  const config = (name, main) => `name="${name}"\nmain="${main}"\ncompatibility_date="2026-12-01"\n`;
  await writeFile(join(dir, "main.toml"), config("local-install", "entry.mjs") + `[vars]\nCONTENT_DOMAIN="localhost"\nLOGIN_ORIGIN="https://relay.example.test"\nACCESS_CHECK_KEY="${key}"\n[[services]]\nbinding="RELAY"\nservice="local-relay"\n[[services]]\nbinding="PAGE"\nservice="local-page"\n`);
  await writeFile(join(dir, "relay.toml"), config("local-relay", "relay.mjs"));
  await writeFile(join(dir, "page.toml"), config("local-page", "page.mjs"));
  const probe = createServer(); await new Promise(r => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port; await new Promise(r => probe.close(r));
  child = spawn(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state"), ...["main", "relay", "page"].flatMap(name => ["-c", join(dir, name + ".toml")])], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.stdout.on("data", c => { log += c; }); child.stderr.on("data", c => { log += c; });
  let ready = false;
  for (let n = 0; n < 300 && child.exitCode === null; n++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).status === 404) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  assert(ready, "Wrangler did not start:\n" + log);

  // Browsers take *.localhost for this Mac, and as safe as https, which a Secure cookie needs.
  // A profile of its own on disk: in a private window, Playwright's usual one, nothing can be installed.
  const visit = async (name) => {
    const context = browser = await chromium.launchPersistentContext(join(dir, "profile-" + name), { channel: "chromium" });
    const page = await context.newPage(), base = `http://words--${name}.localhost:${port}`;
    assert.equal((await page.goto(base + "/")).status(), 403, "a private page opened without signing in");
    await page.goto(`${base}/__yoke/access?grant=${grant}`);
    assert.equal(await page.textContent("h1"), "/");
    const cdp = await context.newCDPSession(page);
    const { data, errors } = await cdp.send("Page.getAppManifest");
    assert.deepEqual(errors, []);
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    return { context, page, base, manifest: JSON.parse(data), refused: installabilityErrors.map(e => e.errorId) };
  };
  const seen = {};
  for (const [what, name] of Object.entries({ plain: PLAIN, own: OWN, drawn: DRAWN })) {
    const v = await visit(name);
    assert.deepEqual(v.refused, [], `${what} can't be installed`);
    assert.equal((await v.page.goto(v.base + v.manifest.start_url)).status(), 200);
    const cookie = (await v.context.cookies()).find(c => c.name === "__Host-yoke-preview");
    const days = Math.round((cookie.expires - Date.now() / 1000) / 86400);
    seen[what] = { name: v.manifest.name, icon: v.manifest.icons[0].src.replace(v.base, ""), opens: new URL(v.page.url()).pathname, scope: v.manifest.scope, days };
    await v.context.close();
  }
  assert.deepEqual(seen, {
    plain: { name: "Words & Verbs", icon: "/__yoke/icon.svg?letter=W", opens: "/", scope: "/", days: 30 },
    own: { name: "Own name", icon: "/icon.png", opens: "/app/deck", scope: "/", days: 30 },
    drawn: { name: "Drawn", icon: "/icon.png", opens: "/", scope: "/", days: 30 },
  });
  console.log("PASS Chromium can install a private page with its own manifest, its own icon or neither, and each opens signed in for 30 days.");
} finally {
  await browser?.close();
  if (child && child.exitCode === null) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    await Promise.race([new Promise(r => child.once("exit", r)), new Promise(r => setTimeout(r, 3000))]);
    if (child.exitCode === null) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  }
  await rm(dir, { recursive: true, force: true });
}
