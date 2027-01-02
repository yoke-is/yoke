import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// relay/scripts/build-redact.mjs in a small copy of the repo, with stand-ins for cargo-slot.sh and rustc.
const repoRoot = join(__dirname, "..");
let repo: string;
const at = (file: string) => join(repo, file);
const put = (file: string, text: string) => writeFileSync(at(file), text);
const wasm = () => readFileSync(at("relay/src/redact.wasm"), "utf8");
const builds = () => (existsSync(at("builds")) ? readFileSync(at("builds"), "utf8").trim().split("\n") : []);

function run(env: Record<string, string> = {}, args = [at("relay/scripts/build-redact.mjs")]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, args, {
    cwd: tmpdir(), encoding: "utf8", env: { ...process.env, RUSTC: at("rustc"), RUST_IS: "rustc 1.0.0", ...env },
  });
  return { status, out: stdout + stderr };
}

beforeEach(() => {
  // A folder name with a space, which Cargo's dependency file escapes.
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), "yoke-redact-"))), "my yoke");
  for (const dir of ["scripts", "relay/scripts", "relay/src", "relay/redact-wasm/src", "src-tauri/src"]) mkdirSync(at(dir), { recursive: true });
  for (const file of ["build-redact.mjs", "redact-built.mjs"]) cpSync(join(repoRoot, "relay/scripts", file), at(`relay/scripts/${file}`));
  put("relay/redact-wasm/Cargo.toml", "toml");
  put("relay/redact-wasm/Cargo.lock", "lock");
  put("relay/redact-wasm/src/lib.rs", "lib");
  put("src-tauri/src/redact.rs", "redact");
  put("scripts/cargo-slot.sh", `#!/bin/bash
echo "$*" >> "${repo}/builds"
[ -z "$FAIL" ] || exit 7
out=redact-wasm/target/wasm32-unknown-unknown/release; mkdir -p "$out"
cat redact-wasm/src/lib.rs ../src-tauri/src/redact.rs > "$out/yoke_redact_wasm.wasm"
[ -z "$EDIT" ] || echo edited > "${repo}/src-tauri/src/redact.rs"
r="${repo.replace(/ /g, "\\\\ ")}"
echo "$r/$out/yoke_redact_wasm.wasm: $r/relay/redact-wasm/src/lib.rs $r/src-tauri/src/redact.rs" > "$out/yoke_redact_wasm.d"
`);
  put("rustc", `#!/bin/bash\necho "$RUST_IS"\n`);
  for (const file of ["scripts/cargo-slot.sh", "rustc"]) chmodSync(at(file), 0o755);
  // Older than the build, as a checkout's files are.
  for (const file of ["relay/scripts/build-redact.mjs", "relay/redact-wasm/Cargo.toml", "relay/redact-wasm/Cargo.lock", "relay/redact-wasm/src/lib.rs", "src-tauri/src/redact.rs"]) utimesSync(at(file), 1, 1);
});
afterEach(() => rmSync(join(repo, ".."), { recursive: true, force: true }));

describe("npm run build:redact", () => {
  it("builds once, then asks for no build slot while the source is the same", () => {
    expect(run().status).toBe(0);
    expect(wasm()).toBe("libredact");
    expect(builds()).toEqual(["build --release --locked --target wasm32-unknown-unknown --manifest-path redact-wasm/Cargo.toml --target-dir redact-wasm/target"]);
    const again = run();
    expect(again.status).toBe(0);
    expect(again.out).toContain("already built");
    expect(builds()).toHaveLength(1);
  });

  it.each([
    ["the app's redactor", "src-tauri/src/redact.rs"],
    ["the redactor's own source", "relay/redact-wasm/src/lib.rs"],
    ["its manifest", "relay/redact-wasm/Cargo.toml"],
    ["its lock file", "relay/redact-wasm/Cargo.lock"],
    ["the built file itself", "relay/src/redact.wasm"],
  ])("builds again when %s changed", (_, file) => {
    run();
    put(file, "changed");
    utimesSync(at(file), 1, 1); // told by what it holds, not by its date
    run();
    expect(builds()).toHaveLength(2);
  });

  it("builds again when the script, which holds Cargo's arguments, changed", () => {
    run();
    put("relay/scripts/build-redact.mjs", `${readFileSync(at("relay/scripts/build-redact.mjs"), "utf8")}\n`);
    run();
    expect(builds()).toHaveLength(2);
  });

  it("builds again when the compiler changed, the built file is gone, or a source is gone", () => {
    run();
    run({ RUST_IS: "rustc 2.0.0" });
    expect(builds()).toHaveLength(2);
    rmSync(at("relay/src/redact.wasm"));
    run({ RUST_IS: "rustc 2.0.0" });
    expect(builds()).toHaveLength(3);
    rmSync(at("src-tauri/src/redact.rs"));
    run({ RUST_IS: "rustc 2.0.0" });
    expect(builds()).toHaveLength(4);
  });

  it("doesn't take a build for current when its source changed while it ran", () => {
    expect(run({ EDIT: "1" }).status).toBe(0);
    run();
    expect(builds()).toHaveLength(2);
    expect(wasm()).toBe("libedited\n");
  });

  it("nor when it changed while the build was being noted", () => {
    // The compiler is asked its version just then: this one saves a source as it answers.
    put("rustc", `#!/bin/bash\n[ -z "$EDIT_LATE" ] || echo late > "${repo}/src-tauri/src/redact.rs"\necho "$RUST_IS"\n`);
    expect(run({ EDIT_LATE: "1" }).status).toBe(0);
    expect(wasm()).toBe("libredact");
    run();
    expect(builds()).toHaveLength(2);
    expect(wasm()).toBe("liblate\n");
  });

  it("fails as Cargo did, and the next run tries again", () => {
    expect(run({ FAIL: "1" }).status).toBe(7);
    expect(existsSync(at("relay/src/redact.wasm"))).toBe(false);
    run();
    expect(builds()).toHaveLength(2);
  });
});

describe("a direct vitest run in relay/", () => {
  const NOT_BUILT = "relay/src/redact.wasm is not built from this source: run npm run build:redact in relay/";
  const check = (env?: Record<string, string>) => run(env, [at("relay/scripts/build-redact.mjs"), "--check"]);
  // What vitest does with a globalSetup file before any test.
  const setup = (command = "npx") => run({ npm_lifecycle_event: command }, ["--input-type=module", "-e", `await (await import(${JSON.stringify(pathToFileURL(at("relay/scripts/redact-built.mjs")).href)})).default()`]);

  it("goes on when redact.wasm is built from this source", () => {
    run();
    expect(check()).toEqual({ status: 0, out: "" });
    expect(setup()).toEqual({ status: 0, out: "" });
  });

  it.each([
    ["the app's redactor changed since", () => put("src-tauri/src/redact.rs", "changed")],
    ["the file was built before builds were recorded", () => rmSync(at("relay/redact-wasm/target/redact-built.json"))],
    ["there is no built file", () => rmSync(at("relay/src/redact.wasm"))],
  ])("stops and names the command when %s, building nothing", (_, change) => {
    run();
    change();
    expect(check()).toEqual({ status: 1, out: `${NOT_BUILT}\n` });
    expect(setup()).toEqual({ status: 1, out: `${NOT_BUILT}\n` });
    expect(builds()).toHaveLength(1);
  });

  it("leaves npm test, which has just built, to go on after a build that couldn't be noted", () => {
    run({ EDIT: "1" });
    expect(check().status).toBe(1);
    expect(setup("test")).toEqual({ status: 0, out: "" });
  });

  it("asks before any test", () => {
    expect(readFileSync(join(repoRoot, "relay/vitest.config.ts"), "utf8")).toContain('globalSetup: "./scripts/redact-built.mjs"');
  });
});
