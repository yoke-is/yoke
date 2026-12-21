import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("./time-rust-tests.sh", import.meta.url));
let dir: string;
let cargo: string;
let calls: string;

// A stand-in cargo that answers as libtest does: mod::slow is listed by two binaries and waits,
// mod::bad fails, mod::crash dies with no summary, mod::skipped runs nothing (as an #[ignore] test does), and the filters
// broken:: and refused:: fail the build or the run without running a test.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "time-rust-tests-"));
  cargo = join(dir, "cargo");
  calls = join(dir, "calls.log");
  writeFileSync(cargo, `#!/bin/bash
printf '%s\\n' "$*" >> "${calls}"
case " $* " in
  *" broken:: --list "*) printf 'error[E0425]: cannot find value x\\n' >&2; exit 101 ;;
  *" refused:: --list "*) printf 'refused::one: test\\n' ;;
  *" --exact refused::one "*) printf 'cargo-slot: under 20 GiB free, not building\\n' >&2; exit 28 ;;
  *" mod:: --list "*) printf 'mod::fast: test\\nmod::slow: test\\nmod::bad: test\\nmod::crash: test\\nmod::skipped: test\\nmod::slow: test\\n'; printf 'warning: noise\\n' >&2 ;;
  *" --exact mod::slow "*) sleep 0.6; printf 'test result: ok. 0 passed; 0 failed\\ntest result: ok. 1 passed; 0 failed\\n' ;;
  *" --exact mod::bad "*) printf 'running 1 test\\nassertion failed: left == right\\ntest result: FAILED. 0 passed; 1 failed\\n'; exit 101 ;;
  *" --exact mod::crash "*) printf 'running 1 test\\nerror: test failed, signal: 6, SIGABRT\\n'; exit 101 ;;
  *" --exact mod::skipped "*) printf 'test result: ok. 0 passed; 0 failed; 1 ignored\\n' ;;
  *" --exact "*) printf 'test result: ok. 1 passed; 0 failed\\n' ;;
esac
`);
  chmodSync(cargo, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env, YOKE_TIME_CARGO: cargo, TMPDIR: dir } });

it("times each matching test alone, slowest first, and shows why one failed", () => {
  const r = run("mod::", "--features", "dev-tools");
  expect(r.status).toBe(1);
  const [table, failure] = r.stdout.split("\n--- ");
  const rows = table.trim().split("\n").map((l) => l.trim().split(/\s+/));
  expect(rows[0].slice(1)).toEqual(["ok", "mod::slow"]);
  expect(parseFloat(rows[0][0])).toBeGreaterThanOrEqual(0.5);
  expect(Object.fromEntries(rows.map((row) => [row[2], row[1]]))).toEqual({ "mod::slow": "ok", "mod::fast": "ok", "mod::bad": "FAILED", "mod::crash": "FAILED", "mod::skipped": "not-run" });
  expect(failure).toContain("mod::bad ---\nrunning 1 test\nassertion failed: left == right");
  const log = readFileSync(calls, "utf8").trim().split("\n");
  expect(log[0]).toBe("test --features dev-tools -- mod:: --list --format terse");
  expect(log.filter((l) => l.includes("--exact mod::slow"))).toEqual(["test --features dev-tools -- --exact mod::slow --test-threads=1"]);
  expect(r.stdout).toContain("mod::crash ---\nrunning 1 test\nerror: test failed, signal: 6, SIGABRT");
  expect(log).toHaveLength(6);
});

it("stops with cargo's error when listing the tests fails", () => {
  const r = run("broken::");
  expect(r.status).toBe(4);
  expect(r.stderr).toContain("Listing the tests failed:\nerror[E0425]: cannot find value x");
});

it("stops when cargo refuses a run without running the test", () => {
  const r = run("refused::");
  expect(r.status).toBe(4);
  expect(r.stderr).toContain("cargo exited 28 on refused::one without running it:\ncargo-slot: under 20 GiB free");
  expect(r.stdout).toBe("");
});

it("says so when no test matches, and asks for a filter", () => {
  const none = run("nothing::");
  expect(none.status).toBe(3);
  expect(none.stderr).toContain("No tests match nothing::");
  const bare = run();
  expect(bare.status).toBe(2);
  expect(bare.stderr).toContain("usage:");
});
