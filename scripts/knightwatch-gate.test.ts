import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("./ci/knightwatch-gate.sh", import.meta.url));
// gh stub: answers each API read from a fixture file, through the caller's own --jq filter.
const gh = `#!/bin/bash
for a; do case $a in repos/*) path=$a ;; esac; done
while [ $# -gt 0 ]; do [ "$1" = --jq ] && expr=$2; shift; done
case $path in */pulls/*) f=pulls ;; */statuses) f=statuses ;; */comments) f=comments ;; *) echo "unexpected gh $path" >&2; exit 2 ;; esac
jq -r "$expr" "$FIXTURES/$f.json"
`;
// date stub: refuses GNU's -d as macOS's BSD date does, so Linux CI catches a GNU-only call.
const date = `#!/bin/bash
for a; do [ "$a" = -d ] && { echo "date: illegal option -- d" >&2; exit 1; }; done
exec /bin/date "$@"
`;
const marker = "<!-- knightwatch-reviewer:auto-post -->";
const review = {
  user: { login: "srosro" }, author_association: "COLLABORATOR", created_at: "2026-01-01T10:00:00Z",
  body: `${marker}\n> 📋 First review of this PR — reviewed \`abc1234\`.\n\n1. [medium] [from: a] x\n2. [open] [from: b] y\n3. [low] [from: c] z\n`,
};
const reply = (body: string, login = "author") =>
  ({ user: { login }, author_association: "NONE", created_at: "2026-01-01T10:30:00Z", body });
const kwStatus = (state: string, login = "srosro") =>
  ({ context: "knightwatch", creator: { login }, created_at: "2026-01-01T09:20:00Z", state });
const unanswered = "failure: Answer KnightWatch finding(s) 1, 2: see .agents/skills/knightwatch-round";

function gate(at: string, comments: object[], statuses: object[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "knightwatch-gate-"));
  try {
    const fixtures = { pulls: { head: { sha: "abc1234def" }, user: { login: "author" }, created_at: "2026-01-01T09:00:00Z" }, statuses, comments };
    for (const [name, data] of Object.entries(fixtures)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(data));
    for (const [name, stub] of Object.entries({ gh, date })) {
      writeFileSync(join(dir, name), stub);
      chmodSync(join(dir, name), 0o755);
    }
    const run = spawnSync("bash", [script, "7"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURES: dir, GITHUB_REPOSITORY: "o/r", DRY_RUN: "1", AT: at },
    });
    expect(run.stderr).toBe("");
    return run.stdout.trim().replace(/^#7 abc1234 /, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it.each([
  ["no review yet, 10 min in", "2026-01-01T09:10:00Z", [], [], "pending: Waiting for a KnightWatch review"],
  ["no review after 45 min", "2026-01-01T09:50:00Z", [], [], "success: No KnightWatch review after 45 min"],
  ["review running past 45 min", "2026-01-01T09:50:00Z", [], [kwStatus("pending")], "pending: KnightWatch review in progress"],
  ["approved head", "2026-01-01T11:00:00Z", [review], [kwStatus("success")], "success: KnightWatch approved this head"],
  ["approval from another account", "2026-01-01T11:00:00Z", [review], [kwStatus("success", "mallory")], unanswered],
  ["unanswered review", "2026-01-01T11:00:00Z", [review], [], unanswered],
  ["free-form numbered reply", "2026-01-01T11:00:00Z", [review, reply("1. Done\n2. Sure")], [], unanswered],
  ["round with a blank decline", "2026-01-01T11:00:00Z", [review, reply("KnightWatch round:\n1. Declined:\n2. Fixed in abc1234: y")], [],
    "failure: Answer KnightWatch finding(s) 1: see .agents/skills/knightwatch-round"],
  ["complete round", "2026-01-01T11:00:00Z", [review, reply("KnightWatch round:\n1. Declined: can't happen\n2. Fixed in abc1234: y")], [],
    "success: Every KnightWatch finding above low has an answer"],
  ["complete round from a stranger", "2026-01-01T11:00:00Z", [review, reply("KnightWatch round:\n1. Declined: no\n2. Fixed in abc1234: y", "stranger")], [], unanswered],
])("knightwatch-gate: %s", (_name, at, comments, statuses, want) => {
  expect(gate(at, comments, statuses)).toBe(want);
});
