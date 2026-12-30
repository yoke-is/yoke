import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const HOOK = "scripts/ci/own-mac-job-started.sh";
const dir = mkdtempSync(join(tmpdir(), "own-mac-hook-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ours = { id: 7, full_name: "yoke-is/yoke" };
const fork = { id: 8, full_name: "someone/yoke" };
const ref = `refs/heads/gh-readonly-queue/main/pr-12-${"a1".repeat(20)}`;
const group = (over = {}) => ({ repository: ours, merge_group: { base_ref: "refs/heads/main", head_ref: ref, ...over } });
const push = (to) => ({ repository: ours, ref: to });
const pull = (repo) => ({ repository: ours, pull_request: { head: { repo } } });

let n = 0;
/**
 * Runs the hook as the runner does (`bash -e FILE`, a child of the job's process), then a step marked
 * `if: always()`. `body` is the event file: an object, raw text, or null for no file. `cancel` sends
 * the hook those signals once it has started to refuse. The outer shell stands in for the runner: it
 * catches SIGINT, which Linux's sh would die of, and a caught signal is back to its default in the hook.
 */
function job(event, body, { repo = "yoke-is/yoke", env = {}, cancel = [] } = {}) {
  const file = join(dir, `event-${n++}.json`);
  if (body !== null) writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  const child = spawn("/bin/sh", ["-c", `trap : INT; /bin/sh -c 'echo $$ >&3; exec /bin/bash -e ${HOOK}'; echo "hook $?"; echo always-step`], {
    stdio: ["ignore", "pipe", "inherit", "pipe"],
    detached: true, // A process group of its own, for SIGINT below.
    env: { PATH: "/usr/bin:/bin", GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: file, OWN_MAC_JOB: "1", ...env },
  });
  let out = "";
  let pid = "";
  child.stdio[3].on("data", (chunk) => (pid += chunk));
  child.stdout.on("data", (chunk) => {
    out += chunk;
    // Bash drops a SIGINT that reaches it alone while it waits for `sleep`, so that one goes to both.
    if (out.includes("Refused: "))
      for (const signal of cancel.splice(0)) process.kill(signal === "SIGINT" ? -child.pid : Number(pid), signal);
  });
  return new Promise((done) => child.on("close", (_code, signal) => done({ out, signal })));
}

const allowed = { out: "hook 0\nalways-step\n", signal: null };
async function refused(run, why) {
  const result = await run;
  expect(result.signal).toBe("SIGKILL");
  expect(result.out).toContain("Refused: ");
  expect(result.out).not.toContain("always-step");
  if (why) expect(result.out).toContain(`Why: ${why}\n`);
}

describe.concurrent("the own Mac's guard", { timeout: 20_000 }, () => {
  it("lets the merge queue and a push to main start", async () => {
    expect(await job("merge_group", group())).toEqual(allowed);
    expect(await job("push", push("refs/heads/main"))).toEqual(allowed);
  });

  it("ends the job, later steps included, for every pull request", async () => {
    const events = ["pull_request", "pull_request_target"];
    await Promise.all(events.flatMap((event) => [fork, ours, null].map((from) => refused(job(event, pull(from)), "not the merge queue or a push"))));
    // Nor does a pull request pass by carrying a merge group's or a push's fields.
    await refused(job("pull_request", { ...pull(fork), ...group(), ref: "refs/heads/main" }), "not the merge queue or a push");
  });

  it("ends a job of any other repository", async () => {
    await refused(job("merge_group", { ...group(), repository: fork }), "another repository");
    await refused(job("merge_group", group(), { repo: "someone/yoke" }), "another repository");
    await refused(job("push", { ...push("refs/heads/main"), repository: fork }), "another repository");
  });

  it("ends a push to any other branch or tag, the merge queue's own among them", async () => {
    const refs = [ref, "refs/heads/main2", "refs/heads/x/refs/heads/main", "refs/tags/main", "refs/heads/main\n", "main"];
    await Promise.all(refs.map((to) => refused(job("push", push(to)), "not a push to main")));
  });

  it("ends a merge group for another branch", async () => {
    await refused(job("merge_group", group({ base_ref: "refs/heads/dev" })), "not a queue for main");
    await refused(job("merge_group", group({ head_ref: "refs/heads/pr-12" })), "not a queue for main");
    await refused(job("merge_group", group({ head_ref: `${ref}\n` })), "not a queue for main");
  });

  it("ends a job of any other event", async () => {
    const events = ["workflow_dispatch", "schedule", "workflow_run", "issue_comment", "merge_group\n", ""];
    await Promise.all(events.map((event) => refused(job(event, { ...group(), ref: "refs/heads/main" }), "not the merge queue or a push")));
  });

  it("ends a job that has no environment of its own", async () => {
    for (const OWN_MAC_JOB of ["", "0"]) await refused(job("merge_group", group(), { env: { OWN_MAC_JOB } }), "no environment of its own");
  });

  it("ends a job when the event can't be read", async () => {
    await refused(job("merge_group", null), "no event file");
    await Promise.all(["", "{", "[]", "{}"].map((body) => refused(job("merge_group", body))));
    await refused(job("merge_group", { repository: ours }));
    await refused(job("push", { repository: ours }));
  });

  it("still ends a refused job that is cancelled meanwhile", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const cancel = [signal];
      await refused(job("pull_request", pull(fork), { cancel }), "not the merge queue or a push");
      expect(cancel).toEqual([]);
    }
  });

  it("isn't swayed by Perl settings in the environment", async () => {
    await refused(job("pull_request", pull(fork), { env: { PERL5OPT: "-Mnonexistent", PERL5LIB: dir } }), "not the merge queue or a push");
  });
});
