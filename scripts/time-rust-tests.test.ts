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

// A stand-in cargo: lists three tests (one in two binaries), sleeps in the slow one, fails the bad one.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "time-rust-tests-"));
  cargo = join(dir, "cargo");
  calls = join(dir, "calls.log");
  writeFileSync(cargo, `#!/bin/bash
printf '%s\\n' "$*" >> "${calls}"
case " $* " in
  *" mod:: --list "*) printf 'mod::fast: test\\nmod::slow: test\\nmod::bad: test\\nmod::slow: test\\n'; printf 'warning: noise\\n' >&2 ;;
  *" --exact mod::slow "*) sleep 0.6 ;;
  *" --exact mod::bad "*) exit 101 ;;
esac
`);
  chmodSync(cargo, 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env, YOKE_TIME_CARGO: cargo, TMPDIR: dir } });

it("times each matching test alone, slowest first, and fails when one failed", () => {
  const r = run("mod::", "--features", "dev-tools");
  expect(r.status).toBe(1);
  const rows = r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/));
  expect(rows[0].slice(1)).toEqual(["ok", "mod::slow"]);
  expect(parseFloat(rows[0][0])).toBeGreaterThanOrEqual(0.5);
  expect(rows.map((row) => row[2]).sort()).toEqual(["mod::bad", "mod::fast", "mod::slow"]);
  expect(rows.find((row) => row[2] === "mod::bad")?.[1]).toBe("FAILED");
  expect(rows.find((row) => row[2] === "mod::fast")?.[1]).toBe("ok");
  const log = readFileSync(calls, "utf8").trim().split("\n");
  expect(log[0]).toBe("test --features dev-tools -- mod:: --list --format terse");
  expect(log.filter((l) => l.includes("--exact mod::slow"))).toEqual(["test --features dev-tools -- --exact mod::slow --test-threads=1 -q"]);
  expect(log).toHaveLength(4);
});

it("says so when no test matches", () => {
  const r = run("nothing::");
  expect(r.status).toBe(3);
  expect(r.stderr).toContain("No tests match nothing::");
});
