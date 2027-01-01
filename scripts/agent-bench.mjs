#!/usr/bin/env node
/** Replay a fixed set of merged pull requests with a coding agent, to compare models and prompts.
 *  How to use it, and what its numbers can and can't say: docs/agent-benchmark.md.
 *
 *    node scripts/agent-bench.mjs check [--only ID]
 *    node scripts/agent-bench.mjs run --label NAME --results FILE --agent CMD --review CMD
 *         [--prompts REF] [--brief FILE] [--only ID] [--rounds 3] [--minutes 45]
 *    node scripts/agent-bench.mjs report --results FILE
 */
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROMPTS = ["AGENTS.md", "CLAUDE.md", "REVIEW.md"];
const BIG = 64 * 1024 * 1024;
/** Git on the repo at `cwd` and no other: not one in a folder above it, nor one a hook's variables name.
 *  An agent can remove its copy's .git, and what runs next is a commit. */
const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", maxBuffer: BIG, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_CEILING_DIRECTORIES: dirname(cwd) },
});

const count = (o, ...keys) => keys.reduce((n, k) => n + (o[k] ?? 0), 0);

/** What an agent's command printed: its last message, its cost and its tokens. Reads the JSON of
 *  `claude -p --output-format json` and of `codex exec --json`; anything else is all message.
 *  A cost or token count that wasn't reported is null, never 0. */
export function readOutput(out) {
  const events = [];
  for (const text of [out, ...out.split("\n")]) {
    try { const v = JSON.parse(text); events.push(...(Array.isArray(v) ? v : [v])); } catch { continue; }
    if (text === out) break;
  }
  let text = null, cost = null, tokens = null;
  for (const e of events) {
    if (e?.type === "result") {
      text = e.result ?? "";
      // Claude's cost is a running total, and only its per-model usage counts its subagents.
      // A session that crashed can end with zeroes, which say nothing.
      cost = e.total_cost_usd || cost;
      const models = Object.values(e.modelUsage ?? {});
      tokens = models.reduce((n, m) => n + count(m, "inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"), 0)
        || count(e.usage ?? {}, "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens") || tokens;
    }
    if (e?.type === "item.completed" && e.item?.type === "agent_message") text = e.item.text;
    // Codex reports each turn, with cached input already inside input_tokens.
    if (e?.type === "turn.completed" && e.usage) tokens = (tokens ?? 0) + count(e.usage, "input_tokens", "output_tokens");
  }
  return { text: text ?? out, cost, tokens };
}

/** What a review's last line says: "PASS", "FAIL", or null when it is anything else. */
export const verdictOf = (review) => review.trim().split("\n").at(-1).replace(/[*_`#]/g, "").trim().match(/^(?:(?:final )?verdict: *)?(PASS|FAIL)\.?$/i)?.[1].toUpperCase() ?? null;

/** One line per label. A replay "landed" when its review passed and the pull request's own tests pass. */
export function report(rows) {
  const lines = [];
  for (const label of new Set(rows.map((r) => r.label))) {
    const own = rows.filter((r) => r.label === label), landed = own.filter((r) => r.landed);
    const total = (key) => (own.some((r) => r[key] === null) ? null : own.reduce((n, r) => n + r[key], 0));
    // What the failed replays cost is part of what each landed one cost.
    const per = (key, show) => (total(key) === null ? "not reported" : landed.length ? show(total(key) / landed.length) : "none landed");
    const rounds = landed.length ? (landed.reduce((n, r) => n + r.rounds, 0) / landed.length).toFixed(1) : "none landed";
    const missed = own.filter((r) => r.reviewed && !r.solved).length;
    lines.push(`${label}: ${landed.length} of ${own.length} landed (${new Set(own.map((r) => r.task)).size} tasks)`,
      `  review rounds per landed: ${rounds}`,
      `  cost per landed: ${per("cost", (n) => `$${n.toFixed(2)}`)}`,
      `  tokens per landed: ${per("tokens", (n) => Math.round(n).toLocaleString("en-US"))}`,
      `  minutes per landed: ${per("minutes", (n) => n.toFixed(1))}`,
      `  passed review but failed the pull request's tests: ${missed}`);
  }
  return lines.join("\n");
}

const GRACE_MS = 2_000;
const children = new Set(), copies = new Set();
let stopping = false;
const stop = (child, signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };

/** Run a shell command in its own process group, and end the group when it exits or its time is up.
 *  SIGTERM goes first: an agent runs its own commands in groups this can't reach, and stops them itself. */
function sh(command, { cwd, input = "", minutes, env = process.env }) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    let out = "", err = "", late = false;
    const timer = setTimeout(async () => { late = true; stop(child, "SIGTERM"); await sleep(GRACE_MS); stop(child, "SIGKILL"); }, minutes * 60_000);
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
    child.stdin.on("error", () => {}); // It may exit without reading.
    child.stdin.end(input);
    child.on("exit", async () => {
      clearTimeout(timer);
      if (!late) stop(child, "SIGKILL"); // Past its time, the rest of the group still gets its grace.
      // Anything still running elsewhere may hold the output open; what it had to say has arrived by now.
      await sleep(GRACE_MS, undefined, { ref: false });
      child.stdout.destroy();
      child.stderr.destroy();
    });
    child.on("close", (code) => {
      children.delete(child);
      // After Ctrl-C nothing goes on from here: a run cut short isn't a result.
      if (!stopping) resolve({ code, late, out, err });
    });
  });
}

/** Remove a copy, or say where it is: something the agent left running can still be writing there, and
 *  neither the other tasks nor Ctrl-C should stop for that. */
function removeCopy(dir) {
  copies.delete(dir);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { console.error(`couldn't remove ${dir}: ${e.message}`); }
}

/** The agent gets this Mac's settings and sign-ins, but not what makes it part of a running swarm or
 *  session, nor GitHub's sign-in, since the answer is there. */
function agentEnv(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KITCHEN_|PLOW_|BEADS_|CLAUDE_CODE_(?!OAUTH_TOKEN|USE_)|CLAUDECODE$|CLAUDE_PID$|CLAUDE_EFFORT$|GH_|GITHUB_|GIT_)/.test(k)));
  return { ...env, GH_CONFIG_DIR: join(dir, "no-gh"), GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: dir };
}

/** The repo as it was before the pull request, with no history or remote to read the answer from. */
async function copyBefore(task, dir, prompts) {
  const work = join(dir, "work");
  mkdirSync(work);
  const tar = join(dir, "base.tar");
  git(ROOT, "archive", "-o", tar, `${task.merged}^`);
  execFileSync("tar", ["-xf", tar, "-C", work]);
  if (prompts) put(work, prompts, PROMPTS);
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "Benchmark");
  git(work, "config", "user.email", "benchmark@localhost");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "config", "core.hooksPath", "/dev/null");
  git(work, "config", "maintenance.auto", "false"); // It goes on in the background, and could still be writing when the copy is removed.
  save(work, "Start");
  const { code, err } = await sh("npm ci --no-audit --no-fund --prefer-offline", { cwd: work, minutes: 10 });
  if (code !== 0) throw new Error(`npm ci failed: ${err.trim().split("\n").at(-1)}`);
  return work;
}
function save(work, message) {
  rmSync(join(work, ".git/index.lock"), { force: true }); // Left by a git that a time limit killed.
  git(work, "add", "-A");
  git(work, "commit", "-q", "--allow-empty", "-m", message);
}

/** Copy these files into `work` as they are at `ref`. */
function put(work, ref, files) {
  for (const file of files) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), git(ROOT, "show", `${ref}:${file}`));
  }
}

/** What the pull request's own tests say of `work`: "pass", "fail", or "didn't run", as when the code
 *  doesn't load; and which failed. The agent never sees them. */
async function grade(task, work, env) {
  put(work, task.merged, task.tests);
  const { code, late, out, err } = await sh(`npx vitest run ${task.tests.join(" ")}`, { cwd: work, minutes: 10, env });
  const said = (out + err).replace(/\x1b\[[0-9;]*m/g, "");
  const failed = [...new Set([...said.matchAll(/^\s*FAIL\s+(.+)$/gm)].map((m) => m[1]))];
  if (late || !/^\s*Tests\s.*\d+ (passed|failed)/m.test(said)) return { verdict: "didn't run", failed };
  return { verdict: code === 0 ? "pass" : "fail", failed };
}

const buildPrompt = (task, brief, findings) => `${brief}You are working in a copy of the Yoke repo. Read AGENTS.md first and follow it, except its steps for the task tracker, pull requests, the merge queue and the final report: there are none here.

The task:
${task.ask}

Add or change tests for it, and run the tests and the typecheck for what you touched. Work only from this folder: don't look for this change on GitHub, on the web or elsewhere on this Mac. Don't commit.${findings ? `

An earlier attempt is already in the code. Its reviewer asked for changes. Fix what is right in this review:
${findings}` : ""}`;

const reviewPrompt = (task, base) => `Review a change to the Yoke repo that someone else made. Read REVIEW.md first; it sets the bar. Work only from this folder, and don't edit anything.

What was asked:
${task.ask}

The change is \`git diff ${base} HEAD\`. List each finding with its file and line and what goes wrong. End with one last line: PASS if nothing Critical, High or Important is left, otherwise FAIL.`;

async function replay(task, o, dir, work) {
  const started = Date.now();
  const base = git(work, "rev-parse", "HEAD").trim();
  const env = agentEnv(dir);
  // Filled in as it goes, so an error on the way keeps what was already spent.
  const row = { at: new Date(started).toISOString(), label: o.label, task: task.id, landed: false, reviewed: false, solved: false, rounds: 0, cost: 0, tokens: 0, minutes: 0, problem: null, prompts: o.prompts, agent: o.agent, review: o.review, tests: "didn't run", failed: [], findings: "", change: "" };
  const ask = async (who, command, input) => {
    const ran = await sh(command, { cwd: work, input, minutes: o.minutes, env });
    const said = readOutput(ran.out);
    // One call that didn't report makes the total unknown, not smaller.
    for (const key of ["cost", "tokens"]) row[key] = row[key] === null || said[key] === null ? null : row[key] + said[key];
    if (ran.late) row.problem = `${who} ran past ${o.minutes} minutes`;
    else if (ran.code !== 0) row.problem = `${who} exited ${ran.code}: ${(ran.err || said.text).trim().slice(-300)}`;
    return said.text;
  };
  try {
    while (row.rounds < o.rounds && !row.reviewed) {
      await ask("agent", o.agent, buildPrompt(task, o.brief, row.findings));
      save(work, `Round ${row.rounds + 1}`);
      row.change = git(work, "diff", base, "HEAD");
      if (!row.problem && !row.change) row.problem = "agent changed nothing";
      if (row.problem) break;
      const built = git(work, "rev-parse", "HEAD").trim();
      const review = await ask("reviewer", o.review, reviewPrompt(task, base));
      rmSync(join(work, ".git/index.lock"), { force: true });
      git(work, "reset", "-q", "--hard", built);
      git(work, "clean", "-fdq");
      if (row.problem) break;
      row.findings = review;
      if (!verdictOf(review)) { row.problem = "reviewer gave no verdict"; break; }
      row.rounds++;
      row.reviewed = verdictOf(review) === "PASS";
    }
    row.minutes = (Date.now() - started) / 60_000;
    // Judged last, and never told to the agent, so passing them is worth something.
    ({ verdict: row.tests, failed: row.failed } = await grade(task, work, env));
    row.solved = row.tests === "pass";
    row.landed = row.reviewed && row.solved;
  } catch (e) {
    row.minutes ||= (Date.now() - started) / 60_000;
    row.problem ??= `the benchmark stopped: ${e.message}`;
  }
  return row;
}

/** Each task's tests must fail before its pull request and pass after it, or they judge nothing. */
async function check(task, work) {
  const { verdict: before } = await grade(task, work);
  put(work, task.merged, git(ROOT, "diff", "--name-only", "--no-renames", "--diff-filter=AM", `${task.merged}^`, task.merged).trim().split("\n"));
  const { verdict: after } = await grade(task, work);
  const ok = before === "fail" && after === "pass";
  console.log(`${ok ? "ok" : "BROKEN"} ${task.id}: ${before} before, ${after} after`);
  return ok;
}

/** Ctrl-C from a terminal can end a git command first; let its handler run before that error counts. */
const settle = () => sleep(50);

async function main() {
  const text = { type: "string" };
  const { values, positionals: [command] } = parseArgs({
    allowPositionals: true,
    options: { label: text, results: text, agent: text, review: text, brief: text, only: text, prompts: { ...text, default: "HEAD" }, rounds: { ...text, default: "3" }, minutes: { ...text, default: "45" } },
  });
  const need = (...keys) => { for (const k of keys) if (!values[k]) throw new Error(`${command} needs --${k}`); };
  if (command === "report") {
    need("results");
    return console.log(report(readFileSync(values.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))));
  }
  if (command !== "check" && command !== "run") throw new Error("Say check, run or report. See docs/agent-benchmark.md.");
  const tasks = JSON.parse(readFileSync(join(ROOT, "scripts/agent-bench.json"), "utf8")).filter((t) => !values.only || t.id === values.only);
  if (!tasks.length) throw new Error(`No task is called ${values.only}`);
  const o = { ...values, rounds: Number(values.rounds), minutes: Number(values.minutes) };
  if (!(Number.isInteger(o.rounds) && o.rounds > 0 && o.minutes > 0)) throw new Error("--rounds and --minutes must be more than 0");
  if (command === "run") {
    need("label", "results", "agent", "review");
    // The agent runs in the copy, so a script named from here needs its whole path.
    for (const k of ["agent", "review"]) o[k] = o[k].replace(/^\S+/, (w) => (w.includes("/") && existsSync(w) ? `'${resolve(w).replaceAll("'", "'\\''")}'` : w));
    o.prompts = git(ROOT, "rev-parse", "--verify", `${o.prompts}^{commit}`).trim();
    o.brief = o.brief ? `${readFileSync(o.brief, "utf8").trim()}\n\n` : "";
    appendFileSync(o.results, ""); // Find out now, not after the first replay is paid for.
  }
  for (const task of tasks) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-bench-")));
    copies.add(dir);
    try {
      let work;
      try { work = await copyBefore(task, dir, command === "run" ? o.prompts : null); } catch (e) {
        await settle();
        console.error(`skipped ${task.id}: ${e.message}`);
        process.exitCode = 1;
        continue;
      }
      if (command === "check") {
        const ok = await check(task, work).catch(async (e) => { await settle(); console.log(`BROKEN ${task.id}: ${e.message.trim().replace(/\s*\n\s*/g, ": ")}`); });
        if (!ok) process.exitCode = 1;
        continue;
      }
      const row = await replay(task, o, dir, work);
      await settle();
      console.log(`${row.landed ? "landed" : "not landed"} ${task.id}: ${row.rounds} review rounds, ${row.cost === null ? "cost not reported" : `$${row.cost.toFixed(2)}`}${row.problem ? `, ${row.problem}` : ""}`);
      try { appendFileSync(o.results, `${JSON.stringify(row)}\n`); } catch (e) {
        // It was paid for, so it is printed whole. The run ends here: the next result would be lost too.
        console.error(JSON.stringify(row));
        throw e;
      }
    } finally { removeCopy(dir); }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, async () => { if (stopping) return; stopping = true; for (const c of children) stop(c, "SIGTERM"); if (children.size) await sleep(GRACE_MS); for (const c of children) stop(c, "SIGKILL"); for (const d of copies) removeCopy(d); process.exit(130); });
  main().catch((e) => { console.error(e.message); process.exitCode = 2; });
}
