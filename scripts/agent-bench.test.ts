import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { passed, readOutput, report } from "./agent-bench.mjs";
import { gitFixtureEnv } from "./git-fixture-env";

const SCRIPT = join(__dirname, "agent-bench.mjs");

describe("what an agent's command printed", () => {
  it("reads Claude Code's cost, tokens and last message", () => {
    const out = JSON.stringify({ type: "result", result: "Done.", total_cost_usd: 0.25, usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } });
    expect(readOutput(out)).toEqual({ text: "Done.", cost: 0.25, tokens: 117 });
  });
  it("reads Codex's tokens without counting cached ones twice, and says it gave no cost", () => {
    const out = [
      { type: "item.completed", item: { type: "agent_message", text: "Looking" } },
      { type: "item.completed", item: { type: "agent_message", text: "All good\nPASS" } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } },
    ].map((e) => JSON.stringify(e)).join("\n");
    expect(readOutput(out)).toEqual({ text: "All good\nPASS", cost: null, tokens: 107 });
  });
  it("takes anything else as the message, with nothing reported", () => {
    expect(readOutput("fine\nPASS\n")).toEqual({ text: "fine\nPASS\n", cost: null, tokens: null });
  });
});

it("passes only a review whose last line is PASS", () => {
  expect(["x\nPASS", "x\n**PASS**\n", "PASS."].map(passed)).toEqual([true, true, true]);
  expect(["x\nFAIL", "PASS\nbut one more thing", "End with PASS or FAIL", ""].map(passed)).toEqual([false, false, false, false]);
});

describe("the report", () => {
  const row = { label: "a", task: "t1", landed: true, reviewed: true, solved: true, rounds: 1, cost: 1, tokens: 1000, minutes: 2 };
  it("charges what the failed replays cost to the ones that landed", () => {
    const text = report([row, { ...row, task: "t2", landed: false, solved: false, rounds: 3, cost: 3 }, { ...row, label: "b", cost: null }]);
    expect(text).toContain("a: 1 of 2 landed (2 tasks)");
    expect(text).toContain("review rounds per landed: 1.0");
    expect(text).toContain("cost per landed: $4.00");
    expect(text).toContain("passed review but failed the pull request's tests: 1");
    expect(text.split("b: ")[1]).toContain("cost per landed: not reported");
  });
  it("says none landed rather than dividing by none", () => {
    expect(report([{ ...row, landed: false }])).toContain("cost per landed: none landed");
  });
});

describe("a replay", () => {
  const base = gitFixtureEnv({
    GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  });
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  /** A repo whose second commit is the merged pull request: it makes answer.txt say 42. `npm` and `npx`
   *  are stand-ins, so nothing is installed: the "tests" read answer.txt. */
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "agent-bench-test-"));
    dirs.push(dir);
    const root = join(dir, "repo"), bin = join(dir, "bin"), tmp = join(dir, "tmp");
    for (const d of [join(root, "scripts"), bin, tmp]) mkdirSync(d, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: base });
    copyFileSync(SCRIPT, join(root, "scripts/agent-bench.mjs"));
    for (const f of ["AGENTS.md", "CLAUDE.md", "REVIEW.md"]) writeFileSync(join(root, f), "old rules");
    writeFileSync(join(root, "answer.txt"), "0");
    git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "before");
    writeFileSync(join(root, "answer.txt"), "42");
    writeFileSync(join(root, "answer.test.ts"), "the hidden test");
    git("add", "-A"); git("commit", "-q", "-m", "SECRET merged change");
    writeFileSync(join(root, "scripts/agent-bench.json"), JSON.stringify([{ id: "t1", merged: git("rev-parse", "HEAD").trim(), ask: "Make the answer 42.", tests: ["answer.test.ts"] }]));
    writeFileSync(join(root, "AGENTS.md"), "new rules");
    git("commit", "-q", "-am", "new rules");
    const put = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); return join(bin, name); };
    put("npm", "exit 0");
    put("npx", 'case "$(cat answer.txt)" in 42) echo " Tests  1 passed (1)";; broken) echo " Tests  no tests"; exit 1;; *) echo " FAIL  answer.test.ts > is 42" >&2; echo " Tests  1 failed (1)"; exit 1;; esac');
    const env = { ...base, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, KITCHEN_AGENT: "cook", GH_TOKEN: "secret" };
    const results = join(dir, "results.jsonl"), args = (agent: string, review: string) => [join(root, "scripts/agent-bench.mjs"), "run", "--label", "a", "--results", results, "--agent", agent, "--review", review];
    const run = (agent: string, review: string, ...more: string[]) => {
      const ran = spawnSync(process.execPath, [...args(agent, review), ...more], { env, encoding: "utf8" });
      return { ...ran, rows: readFileSync(results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
    };
    return { dir, tmp, put, run, env, args, check: () => spawnSync(process.execPath, [join(root, "scripts/agent-bench.mjs"), "check"], { env, encoding: "utf8" }) };
  }
  const says = (text: string) => `echo '${JSON.stringify({ type: "result", result: text, total_cost_usd: 0.5, usage: { output_tokens: 10 } })}'`;

  it("gives the reviewer's findings to the next round, and counts rounds and cost until it passes", () => {
    const r = repo();
    const agent = r.put("agent", `cat > ${r.dir}/prompt; if grep -q 'answer is 41' ${r.dir}/prompt; then printf 42 > answer.txt; else printf 41 > answer.txt; fi; ${says("done")}`);
    const review = r.put("review", `cat > /dev/null; if [ "$(cat answer.txt)" = 42 ]; then ${says("PASS")}; else ${says("the answer is 41\\nFAIL")}; fi`);
    const { rows, stdout } = r.run(agent, review);
    expect(rows).toEqual([expect.objectContaining({ label: "a", task: "t1", landed: true, reviewed: true, solved: true, rounds: 2, cost: 2, tokens: 40, problem: null })]);
    expect(stdout).toContain("landed t1: 2 review rounds, $2.00");
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it("shows the agent today's rules and nothing of the answer, the swarm or GitHub", () => {
    const r = repo();
    const agent = r.put("agent", `cat > ${r.dir}/prompt; { cat AGENTS.md; git log --all --format=%s; git remote; ls; echo "agent=[$KITCHEN_AGENT] token=[$GH_TOKEN]"; } > ${r.dir}/seen; printf 42 > answer.txt`);
    r.run(agent, "echo PASS");
    const seen = readFileSync(join(r.dir, "seen"), "utf8");
    expect(seen).toContain("new rules");
    expect(seen).toContain("Start");
    expect(seen).toContain("agent=[] token=[]");
    expect(seen + readFileSync(join(r.dir, "prompt"), "utf8")).not.toMatch(/SECRET|answer\.test/);
  });

  it("doesn't land a change its reviewer passed when the hidden tests fail, or when it no longer loads", () => {
    const r = repo();
    for (const answer of ["7", "broken"]) r.run(`printf ${answer} > answer.txt`, "echo PASS");
    const { rows } = r.run("printf 42 > answer.txt", "echo FAIL", "--rounds", "2");
    expect(rows.map((x: { landed: boolean; reviewed: boolean; solved: boolean; rounds: number }) => [x.landed, x.reviewed, x.solved, x.rounds])).toEqual([[false, true, false, 1], [false, true, false, 1], [false, false, true, 2]]);
  });

  it("keeps what a reviewer edits out of the change", () => {
    const r = repo();
    const { rows } = r.run("printf 7 > answer.txt", "printf 42 > answer.txt; echo PASS");
    expect(rows[0]).toMatchObject({ reviewed: true, solved: false, tests: "fail", failed: ["answer.test.ts > is 42"], change: expect.stringMatching(/^\+7$/m) });
  });

  it("records an agent that fails, changes nothing or runs too long, and says which", () => {
    const r = repo();
    r.run("echo no login >&2; exit 3", "echo PASS");
    r.run("true", "echo PASS");
    const { rows } = r.run("sleep 30", "echo PASS", "--minutes", "0.005");
    expect(rows.map((x: { problem: string }) => x.problem)).toEqual(["agent exited 3: no login", "agent changed nothing", "agent ran past 0.005 minutes"]);
    expect(rows.every((x: { landed: boolean; cost: unknown }) => !x.landed && x.cost === null)).toBe(true);
  });

  it("stopped with Ctrl-C, ends what the agent started and removes the copy", async () => {
    const r = repo();
    const child = spawn(process.execPath, r.args(`sh -c 'echo $$ > ${r.dir}/pid; sleep 60'`, "echo PASS"), { env: r.env });
    const ended = new Promise((resolve) => child.on("close", resolve));
    await vi.waitFor(() => expect(existsSync(join(r.dir, "pid")) && readFileSync(join(r.dir, "pid"), "utf8")).toMatch(/\d+\n/), 10_000);
    const pid = Number(readFileSync(join(r.dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    child.kill("SIGINT");
    expect(await ended).toBe(130);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5_000);
    expect(readdirSync(r.tmp)).toEqual([]);
  });

  it("check proves a task's tests fail before its pull request and pass after", () => {
    const { stdout, status } = repo().check();
    expect(stdout).toBe("ok t1: fail before, pass after\n");
    expect(status).toBe(0);
  });
});
