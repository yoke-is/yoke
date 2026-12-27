// A deployed Worker reads a key at run time and its pages never carry it: the relay's own code makes
// the upload, and Miniflare (the runtime Cloudflare runs) runs exactly what that upload holds. Nothing leaves this machine.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";

// The Miniflare that the relay's own wrangler runs on.
const wrangler = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const { Miniflare, Response: Answer } = wrangler("miniflare");

const KEY = "sk_test_only-the-worker-reads-this";
const b64 = (s) => Buffer.from(s).toString("base64");

/** `parseBundle` and `upload` as the relay runs them. */
async function relay() {
  const out = await build({ stdin: { contents: 'export { parseBundle, upload } from "./src/deploy";', resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"], conditions: ["import"], logLevel: "silent", loader: { ".html": "text", ".svg": "text", ".png": "dataurl", ".css": "text" },
    plugins: [{ name: "workers", setup(b) {
      b.onResolve({ filter: /^cloudflare:/ }, () => ({ path: "workers", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class DurableObject {}; export const env = {};" }));
      // Scripts the relay serves as text (wrangler.toml's rules).
      b.onLoad({ filter: /-client\.js$/ }, async ({ path }) => ({ contents: await readFile(path, "utf8"), loader: "text" }));
      b.onLoad({ filter: /\.wasm$/ }, () => ({ contents: "export default {};" }));
    } }] });
  return import(`data:text/javascript;base64,${b64(out.outputFiles[0].text)}`);
}

test("a deployed Worker calls an outside API with its key, and no visitor sees it", async () => {
  const { parseBundle, upload } = await relay();
  const code = `export default { async fetch(request, env) {
    const answer = await fetch("https://api.example/sales", { headers: { authorization: "Bearer " + env.API_KEY } });
    return Response.json({ sales: await answer.json(), greeting: env.GREETING });
  } };`;
  const { worker, files } = await parseBundle({ files: [], worker: {
    main: "worker.js", modules: [{ name: "worker.js", data: b64(code) }], compatibility_date: "2026-10-01", vars: { GREETING: "hi" }, secrets: { API_KEY: KEY },
  } });
  let sent;
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    if (init?.method === "PUT") sent = init.body;
    return Response.json({ success: true, result: {} });
  };
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_DEPLOY_TOKEN: "t", DEPLOY_DISPATCH_NAMESPACE: "projects", DEPLOY_CONTENT_DOMAIN: "users.example.test",
    DEPLOY_ACCESS_SERVICE: "relay", DEPLOY_LOGIN_ORIGIN: "https://relay.example.test", DEPLOY_HOSTING_CHECK_KEY: "local-only-test-key-not-a-real-secret",
    DEPLOY_METERS: { idFromName: (n) => n, get: () => new Proxy({}, { get: () => async () => undefined }) } };
  try { await upload(env, "ydp-0123456789abcdef0123", files, undefined, { user: "user_a", project: "p" }, worker); }
  finally { globalThis.fetch = real; }

  const metadata = JSON.parse(sent.get("metadata"));
  assert.deepEqual(metadata.bindings.map(({ type, name }) => [type, name]), [["plain_text", "GREETING"], ["secret_text", "API_KEY"]]);
  const asked = [];
  const main = metadata.main_module;
  const mf = new Miniflare({ workers: [{
    config: {
      name: "keyed", compatibilityDate: metadata.compatibility_date,
      manifest: { mainModule: main, modules: { [main]: { type: "esm", contents: await sent.get(main).text() } } },
      // Code reads a secret and a plain-text variable alike, as a string on env.
      env: Object.fromEntries(metadata.bindings.map(({ name, text }) => [name, { type: "text", value: text }])),
    },
    dev: { outboundService: { type: "fetcher", handler: (request) => { asked.push([request.url, request.headers.get("authorization")]); return Answer.json(42); } } },
  }] });
  try {
    const page = await mf.dispatchFetch("https://keyed.example/");
    const seen = JSON.stringify([...page.headers]) + await page.text();
    assert.deepEqual(asked, [["https://api.example/sales", `Bearer ${KEY}`]]);
    assert.match(seen, /"sales":42,"greeting":"hi"/);
    assert(!seen.includes(KEY));
  } finally { await mf.dispose(); }
});
