// Builds the self-hosted Yoke server download: the relay bundled for workerd, with selfhost/'s launcher.
//
//   node scripts/package-selfhost.mjs [out-dir]     (default dist-selfhost)
//
// It writes <out>/yoke-server/ and <out>/yoke-server-<version>.tar.gz, and fails if the bundle carries
// anything shaped like a key: every setting comes from the environment of whoever runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const relay = resolve(import.meta.dirname, "..");

/** The Durable Objects, rate limits and compatibility date of the top-level (non-production) Worker. */
export function manifestFrom(toml) {
  const top = toml.split(/^\[env\./m)[0];
  const durableObjects = Object.fromEntries([...top.matchAll(/\[\[durable_objects\.bindings\]\]\s*name = "(\w+)"\s*class_name = "(\w+)"/g)].map((m) => [m[1], m[2]]));
  const rateLimits = Object.fromEntries([...top.matchAll(/\[\[ratelimits\]\]\s*name = "(\w+)"[^[]*?simple = \{ limit = (\d+), period = (\d+) \}/g)].map((m) => [m[1], { limit: Number(m[2]), period: Number(m[3]) }]));
  const compatibilityDate = /^compatibility_date = "([\d-]+)"/m.exec(top)?.[1];
  assert(compatibilityDate, "no compatibility_date in wrangler.toml");
  assert.equal(Object.keys(durableObjects).length, (top.match(/\[\[durable_objects\.bindings\]\]/g) ?? []).length, "a Durable Object binding wrangler.toml lists was not read");
  assert.equal(Object.keys(rateLimits).length, (top.match(/\[\[ratelimits\]\]/g) ?? []).length, "a rate limit wrangler.toml lists was not read");
  return { compatibilityDate, durableObjects, rateLimits };
}

/** Shapes of secrets that must never be in the download. */
export const SECRET_SHAPES = [/\bsk_(?:live|test)_[A-Za-z0-9]{8,}/, /\bpk_live_[A-Za-z0-9]{8,}/, /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----\s*[A-Za-z0-9+/]{40}/, /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{24,}\b/];

export function packageServer(out = join(relay, "dist-selfhost")) {
  const version = JSON.parse(readFileSync(join(relay, "..", "package.json"), "utf8")).version;
  const workerdVersion = JSON.parse(readFileSync(join(relay, "node_modules", "workerd", "package.json"), "utf8")).version;
  const root = join(out, "yoke-server");
  // Only what this script writes is replaced: `out` may hold other things.
  const bundle = join(out, "bundle");
  for (const old of [root, bundle]) rmSync(old, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of readdirSync(out).filter((f) => /^yoke-server-.+\.tar\.gz$/.test(f))) rmSync(join(out, f));
  const built = spawnSync(process.execPath, [join(relay, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--env=", "--outdir", bundle], { cwd: relay, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  assert.equal(built.status, 0, built.stdout + built.stderr);

  const worker = join(root, "worker");
  mkdirSync(worker, { recursive: true });
  // The launcher binds index.js as the module and every other file as text, as wrangler.toml's Text rule does.
  for (const f of readdirSync(bundle).filter((f) => !/\.map$|^README/.test(f))) {
    assert(statSync(join(bundle, f)).isFile() && (f === "index.js" || /\.(html|svg|wasm)$|-(sign-in-client|preview-open-client|shared-item-client|shared-video-client|shared-link-session)\.js$/.test(f)), `the bundle holds ${f}, which the launcher would not bind right`);
    copyFileSync(join(bundle, f), join(worker, f));
  }
  rmSync(bundle, { recursive: true, force: true });
  copyFileSync(join(relay, "selfhost", "ratelimit.js"), join(worker, "ratelimit.js"));
  writeFileSync(join(worker, "manifest.json"), JSON.stringify({ version, ...manifestFrom(readFileSync(join(relay, "wrangler.toml"), "utf8")) }, null, 2) + "\n");
  for (const f of ["yoke-server.mjs", "front.mjs", "yoke-server.env.example", "README.md"]) copyFileSync(join(relay, "selfhost", f), join(root, f));
  copyFileSync(join(relay, "..", "LICENSE"), join(root, "LICENSE"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "yoke-server", version, private: true, type: "module", license: "MIT", engines: { node: ">=20.12" }, scripts: { start: "node yoke-server.mjs" }, dependencies: { workerd: workerdVersion } }, null, 2) + "\n");

  for (const f of readdirSync(root, { recursive: true }).map(String)) {
    if (!/\.(js|mjs|json|html|svg|md|example)$/.test(f)) continue;
    const text = readFileSync(join(root, f), "utf8");
    for (const shape of SECRET_SHAPES) assert(!shape.test(text), `${f} holds something shaped like a secret (${shape})`);
  }
  const tarball = join(out, `yoke-server-${version}.tar.gz`);
  const tar = spawnSync("tar", ["-czf", tarball, "-C", out, "yoke-server"], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  return { root, tarball, version };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { tarball } = packageServer(process.argv[2] && resolve(process.argv[2]));
  console.log(`wrote ${tarball}`);
}
