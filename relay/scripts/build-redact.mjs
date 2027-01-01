// Builds ../redact-wasm into ../src/redact.wasm, unless that file is already what this source builds.
// Cargo would find nothing to do then too, but only after waiting its turn for one of this
// computer's build slots (scripts/cargo-slot.sh), which can take many minutes.
// With --check it builds nothing, and fails when that file isn't what this source builds.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("..", import.meta.url));
const repo = join(relay, "..");
const release = join(relay, "redact-wasm/target/wasm32-unknown-unknown/release");
const wasm = join(relay, "src/redact.wasm");
const record = join(relay, "redact-wasm/target/redact-built.json");
// Read besides the Rust files, which Cargo lists itself. This script holds Cargo's arguments.
const ALWAYS = ["relay/redact-wasm/Cargo.toml", "relay/redact-wasm/Cargo.lock", "relay/scripts/build-redact.mjs"];

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const hashes = (files) => Object.fromEntries(files.map((file) => [file, sha(join(repo, file))]));

/** The compiler's full version, or undefined when it can't be asked. Looked for where cargo-slot.sh looks. */
function compiler() {
  const PATH = [process.env.PATH, join(homedir(), ".cargo/bin")].join(delimiter);
  const run = spawnSync(process.env.RUSTC || "rustc", ["-vV"], { cwd: relay, encoding: "utf8", env: { ...process.env, PATH } });
  return run.status === 0 ? run.stdout : undefined;
}

function upToDate() {
  try {
    const built = JSON.parse(readFileSync(record, "utf8"));
    return sha(wasm) === built.wasm
      && Object.entries(built.sources).every(([file, hash]) => sha(join(repo, file)) === hash)
      && compiler() === built.compiler;
  } catch {
    return false; // no record, or a file it names is gone
  }
}

/** The files Cargo says it compiled, from the dependency file it leaves beside its output. */
function compiled() {
  const line = readFileSync(join(release, "yoke_redact_wasm.d"), "utf8").split("\n", 1)[0];
  return line.slice(line.indexOf(": ") + 2).split(/(?<!\\) /).map((file) => relative(repo, file.replaceAll("\\ ", " ")));
}

const current = upToDate();
if (process.argv.includes("--check")) {
  if (!current) console.error("relay/src/redact.wasm is not built from this source: run npm run build:redact in relay/");
  process.exit(current ? 0 : 1);
}
if (current) {
  console.log("src/redact.wasm is already built from this source.");
  process.exit(0);
}

const started = Date.now();
rmSync(record, { force: true });
const build = spawnSync("../scripts/cargo-slot.sh", [
  "build", "--release", "--locked", "--target", "wasm32-unknown-unknown",
  "--manifest-path", "redact-wasm/Cargo.toml", "--target-dir", "redact-wasm/target",
], { cwd: relay, stdio: "inherit" });
if (build.error) console.error(build.error.message);
if (build.status !== 0) process.exit(build.status ?? 1);
copyFileSync(join(release, "yoke_redact_wasm.wasm"), wasm);

// Without a record the next run builds again, so anything unsure here only costs that.
try {
  const files = [...new Set([...ALWAYS, ...compiled()])];
  const outside = files.some((file) => file.startsWith("..") || isAbsolute(file));
  const built = { wasm: sha(wasm), compiler: compiler(), sources: hashes(files) };
  // Asked after hashing: a file saved later than this differs from its hash, and one saved before it shows here.
  const changedMeanwhile = files.some((file) => statSync(join(repo, file)).mtimeMs >= started);
  if (!outside && !changedMeanwhile && built.compiler) writeFileSync(record, JSON.stringify(built, null, 1));
} catch (error) {
  console.error(`Built, but not noted as built (${error.message}): the next run builds again.`);
}
