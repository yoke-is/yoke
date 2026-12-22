// Builds the self-hosted Yoke server download: the relay bundled for workerd, with selfhost/'s launcher.
//
//   node scripts/package-selfhost.mjs [out-dir]     (default dist-selfhost)
//
// It writes <out>/yoke-server/ and <out>/yoke-server-<version>.tar.gz, and fails if the bundle carries
// anything shaped like a key: every setting comes from the environment of whoever runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

/** A folder's own license files. Where a crate offers a choice, MIT is the one taken. */
function licensesIn(folder, name, wanted = /^licen[sc]e/i) {
  const files = readdirSync(folder).filter((f) => wanted.test(f)).sort();
  assert(files.length, `${name} is bundled but has no license file to copy`);
  return files.map((f) => readFileSync(join(folder, f), "utf8").trim()).join("\n\n");
}

/** The redactor's Rust crates (redact-wasm/), the ones only its build uses included. */
export function crateNotices() {
  const manifest = join(relay, "redact-wasm", "Cargo.toml");
  const listed = spawnSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-unknown-unknown", "--manifest-path", manifest], { encoding: "utf8", maxBuffer: 1 << 26 });
  assert.equal(listed.status, 0, listed.stderr || String(listed.error));
  const crates = JSON.parse(listed.stdout).packages.filter((p) => p.manifest_path !== manifest);
  return crates.map((p) => [`${p.name} ${p.version}`, licensesIn(dirname(p.manifest_path), p.name, /^licen[sc]e-(mit|unicode)/i)]);
}

/**
 * The notices of everything in the bundle that isn't Yoke's own, as [name, text] pairs. `inputs` are the
 * files wrangler built index.js from, and `files` the modules it wrote beside it. An icon or a wasm
 * module this doesn't know fails the build, so nothing new ships without its notice.
 */
export function noticesFor(inputs, files) {
  const repoLicense = (f) => readFileSync(join(relay, "..", "LICENSES", f), "utf8").trim();
  const found = new Map();
  for (const input of inputs) {
    const pkg = /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input)?.[0];
    if (pkg && !found.has(pkg)) {
      const { name, version } = JSON.parse(readFileSync(join(relay, pkg, "package.json"), "utf8"));
      found.set(pkg, [`${name} ${version}`, licensesIn(join(relay, pkg), name)]);
    }
    if (input === "src/freeEmailDomains.json") {
      found.set("free", ["free-email-domains", repoLicense("MIT-free-email-domains.txt")]);
      found.set("disposable", ["disposable-email-domains", repoLicense("CC0-disposable-email-domains.txt")]);
    }
  }
  const notices = [...found.values()];
  const others = files.filter((f) => /\.(svg|wasm)$/.test(f) && !f.endsWith("-yoke-logo.svg"));
  const icons = others.filter((f) => /-(antigravity|claudecode|codex|gemini|grok|muse)\.svg$/.test(f));
  const redactor = others.filter((f) => f.endsWith("-redact.wasm"));
  assert.deepEqual(others.filter((f) => !icons.includes(f) && !redactor.includes(f)), [], "the bundle holds files with no license notice listed here");
  if (icons.length) notices.push(["LobeHub icons", repoLicense("MIT-lobehub-icons.txt")]);
  if (redactor.length) notices.push(...crateNotices());
  return notices;
}

export function packageServer(out = join(relay, "dist-selfhost")) {
  const version = JSON.parse(readFileSync(join(relay, "..", "package.json"), "utf8")).version;
  const workerdVersion = JSON.parse(readFileSync(join(relay, "node_modules", "workerd", "package.json"), "utf8")).version;
  const root = join(out, "yoke-server");
  // Only what this script writes is replaced: `out` may hold other things.
  const bundle = join(out, "bundle");
  const metafile = join(out, "bundle-meta.json");
  for (const old of [root, bundle, metafile]) rmSync(old, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of readdirSync(out).filter((f) => /^yoke-server-.+\.tar\.gz$/.test(f))) rmSync(join(out, f));
  const built = spawnSync(process.execPath, [join(relay, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--env=", "--outdir", bundle, "--metafile", metafile], { cwd: relay, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  assert.equal(built.status, 0, built.stdout + built.stderr);

  const worker = join(root, "worker");
  mkdirSync(worker, { recursive: true });
  // The launcher binds index.js as the module and every other file as text, as wrangler.toml's Text rule does.
  for (const f of readdirSync(bundle).filter((f) => !/\.map$|^README/.test(f))) {
    assert(statSync(join(bundle, f)).isFile() && (f === "index.js" || /\.(html|svg|wasm)$|-(sign-in|preview-open|shared-item)-client\.js$/.test(f)), `the bundle holds ${f}, which the launcher would not bind right`);
    copyFileSync(join(bundle, f), join(worker, f));
  }
  const { outputs } = JSON.parse(readFileSync(metafile, "utf8"));
  const inputs = Object.values(outputs).flatMap((o) => Object.entries(o.inputs)).filter(([, i]) => i.bytesInOutput > 0).map(([f]) => f);
  const notices = noticesFor(inputs, readdirSync(bundle));
  for (const old of [bundle, metafile]) rmSync(old, { recursive: true, force: true });
  copyFileSync(join(relay, "selfhost", "ratelimit.js"), join(worker, "ratelimit.js"));
  writeFileSync(join(worker, "manifest.json"), JSON.stringify({ version, ...manifestFrom(readFileSync(join(relay, "wrangler.toml"), "utf8")) }, null, 2) + "\n");
  for (const f of ["yoke-server.mjs", "front.mjs", "yoke-server.env.example", "README.md"]) copyFileSync(join(relay, "selfhost", f), join(root, f));
  copyFileSync(join(relay, "..", "LICENSE"), join(root, "LICENSE"));
  writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), "The Yoke server includes these third-party works, each under the license after its name.\n" + notices.map(([name, text]) => `\n${"=".repeat(80)}\n${name}\n${"=".repeat(80)}\n\n${text}\n`).join(""));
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
