// Builds the self-hosted Yoke server download: the relay bundled for workerd, with selfhost/'s launcher.
//
//   node scripts/package-selfhost.mjs [out-dir]     (default dist-selfhost)
//
// It writes <out>/yoke-server/ and <out>/yoke-server-<version>.tar.gz, and fails if the bundle carries
// anything shaped like a key: every setting comes from the environment of whoever runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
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

/** An npm package's own license files. */
function licensesIn(folder, name) {
  const files = readdirSync(folder).filter((f) => /^licen[sc]e/i.test(f)).sort();
  assert(files.length, `${name} is bundled but has no license file to copy`);
  return files.map((f) => readFileSync(join(folder, f), "utf8").trim()).join("\n\n");
}

/** Runs one of Rust's tools, looked for where cargo-slot.sh looks, and answers what it printed. */
function rust(tool, args) {
  const PATH = [process.env.PATH, join(homedir(), ".cargo/bin")].join(delimiter);
  const run = spawnSync(tool, args, { cwd: join(relay, "redact-wasm"), encoding: "utf8", env: { ...process.env, PATH }, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, `${tool} ${args.join(" ")}: ${run.error?.message ?? run.stderr}`);
  return run.stdout.trim();
}

/** The notices of the crates the redactor (redact.wasm) is built from, by what Cargo says they are. */
function redactorNotices() {
  const { packages } = JSON.parse(rust("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-unknown-unknown"]));
  return packages.filter((p) => p.source).map((p) => {
    const folder = dirname(p.manifest_path);
    // The Unicode tables regex-syntax holds have a license of their own, beside them.
    const tables = join(folder, "src", "unicode_tables");
    return [`${p.name} ${p.version}`, [licensesIn(folder, p.name), ...(existsSync(tables) ? [licensesIn(tables, `${p.name}'s Unicode tables`)] : [])].join("\n\n")];
  });
}

/** What Rust's own library, which is in the redactor too, asks to be shipped with it. */
const RUST_LIBRARY = "COPYRIGHT-library.html";
const isRedactor = (f) => f.endsWith("-redact.wasm");

/**
 * The notices of the third-party works in the bundle, as [name, text] pairs. `inputs` are the
 * files wrangler built index.js from, and `files` the modules it wrote beside it. An icon or a wasm
 * module this doesn't know fails the build, so neither ships without its notice.
 * Work pasted into Yoke's own files can't be seen from here: list it by hand, as Lucide is.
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
  assert.deepEqual(others.filter((f) => !icons.includes(f) && !isRedactor(f)), [], "the bundle holds files with no license notice listed in noticesFor");
  if (icons.length) notices.push(["LobeHub icons", repoLicense("MIT-lobehub-icons.txt")]);
  if (files.some(isRedactor)) notices.push(...redactorNotices(), ["The Rust standard library", `See ${RUST_LIBRARY}, beside this file.`]);
  if (files.some((f) => f.endsWith("-shared-item-client.js"))) notices.push(["Lucide icons", repoLicense("ISC-lucide.txt")]);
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
    assert(statSync(join(bundle, f)).isFile() && (f === "index.js" || /\.(html|svg|wasm)$|-(sign-in-client|preview-open-client|shared-item-client|shared-video-client|shared-link-session)\.js$/.test(f)), `the bundle holds ${f}, which the launcher would not bind right`);
    copyFileSync(join(bundle, f), join(worker, f));
  }
  const { outputs } = JSON.parse(readFileSync(metafile, "utf8"));
  const inputs = Object.values(outputs).flatMap((o) => Object.entries(o.inputs)).filter(([, i]) => i.bytesInOutput > 0).map(([f]) => f);
  const notices = noticesFor(inputs, readdirSync(bundle));
  if (readdirSync(bundle).some(isRedactor)) copyFileSync(join(rust("rustc", ["--print", "sysroot"]), "share", "doc", "rust", RUST_LIBRARY), join(root, RUST_LIBRARY));
  for (const old of [bundle, metafile]) rmSync(old, { recursive: true, force: true });
  copyFileSync(join(relay, "selfhost", "ratelimit.js"), join(worker, "ratelimit.js"));
  writeFileSync(join(worker, "manifest.json"), JSON.stringify({ version, ...manifestFrom(readFileSync(join(relay, "wrangler.toml"), "utf8")) }, null, 2) + "\n");
  for (const f of ["yoke-server.mjs", "front.mjs", "clientKey.mjs", "yoke-server.env.example", "README.md"]) copyFileSync(join(relay, "selfhost", f), join(root, f));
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
