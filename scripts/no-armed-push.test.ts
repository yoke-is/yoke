import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./no-armed-push.py", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
});
const dir = realpathSync(mkdtempSync(join(tmpdir(), "no-armed-push-")));
const repo = join(dir, "repo"), bin = join(dir, "bin"), noGh = join(dir, "no-gh");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env }).trim();

// The stand-in gh answers by branch: armed (#7), queued (#8), plain (an open PR with neither), looping
// (#10, whose comments the test writes) and anything else (no such branch on GitHub). `mode` makes it
// fail the ways the real one does.
const gh = `#!/bin/sh
echo "$*" | tr '\\n' ' ' >> "${dir}/asked"; echo >> "${dir}/asked"
case "$(cat "${dir}/mode")" in
  signed-out) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4 ;;
  offline) echo "error connecting to api.github.com" >&2; exit 1 ;;
  garbage) echo "<html>"; exit 0 ;;
  slow) sleep 60; exit 0 ;;
esac
pr() { printf '%s\\n' '{"data":{"repository":{"ref":{"associatedPullRequests":{"nodes":[{"number":'$1',"id":"PR_x'$1'","isInMergeQueue":'$2',"autoMergeRequest":'$3',"repository":{"nameWithOwner":"acme/app"},"comments":{"nodes":'"\${4:-[]}"'}}]}}}}}'; }
case "$*" in
  *ref=refs/heads/armed) pr 7 false '{"enabledAt":"2026-01-01T00:00:00Z"}' ;;
  *ref=refs/heads/queued) pr 8 true null ;;
  *ref=refs/heads/plain) pr 9 false null ;;
  *ref=refs/heads/looping) pr 10 false null "$(cat "${dir}/reviews")" ;;
  *ref=refs/heads/no-pr) echo '{"data":{"repository":{"ref":{"associatedPullRequests":{"nodes":[]}}}}}' ;;
  *) echo '{"data":{"repository":{"ref":null}}}' ;;
esac
`;

beforeAll(() => {
  for (const d of [repo, bin, noGh, join(repo, "sub"), join(dir, "elsewhere")]) mkdirSync(d);
  writeFileSync(join(bin, "gh"), gh, { mode: 0o755 });
  symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(noGh, "git"));
  git("init", "-q", "-b", "armed");
  git("commit", "-q", "--allow-empty", "-m", "base");
  for (const b of ["queued", "plain", "no-pr", "local"]) git("branch", b);
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  git("remote", "add", "backup", join(dir, "backup.git"));
  // local pushes to the branch armed under another name, as push.default=upstream does.
  git("config", "branch.local.remote", "origin");
  git("config", "branch.local.merge", "refs/heads/armed");
  git("update-ref", "refs/remotes/origin/armed", "HEAD");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  git("symbolic-ref", "HEAD", "refs/heads/armed");
  writeFileSync(join(dir, "mode"), "");
  writeFileSync(join(dir, "asked"), "");
});

const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
function hook(command: string, { cwd = repo, path = `${bin}:${env.PATH}`, seconds = "20" } = {}) {
  const r = spawnSync(python, [script], {
    input: JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }), encoding: "utf8",
    env: { ...env, PATH: path, YOKE_PUSH_CHECK_SECONDS: seconds }, timeout: 30_000,
  });
  const verdict = r.status === 2 ? "refused" : r.status !== 0 ? `error ${r.status} ${r.stderr}` : r.stdout ? "unchecked" : "clear";
  return { verdict, stderr: r.stderr, stdout: r.stdout };
}
const asked = () => readFileSync(join(dir, "asked"), "utf8").split("\n").filter(Boolean).map((l) => l.match(/owner=.*/)![0].trim());

describe("what GitHub says", () => {
  it("refuses a push while auto-merge is on, and names the command that turns it off", () => {
    const r = hook("git push");
    expect(r.verdict).toBe("refused");
    expect(r.stderr).toContain("PR #7, which has auto-merge on");
    expect(r.stderr).toContain("gh pr merge 7 --repo acme/app --disable-auto");
    expect(asked()).toEqual(["owner=acme -f name=app -f ref=refs/heads/armed"]);
  });

  it("refuses a push to a queued PR, and names a new branch and the command that dequeues it", () => {
    const r = hook("git push origin queued");
    expect(r.verdict).toBe("refused");
    expect(r.stderr).toContain("PR #8, which is in the merge queue");
    expect(r.stderr).toContain("new branch off main");
    expect(r.stderr).toContain('dequeuePullRequest(input:{id:"PR_x8"})');
    expect(r.stderr).not.toContain("--disable-auto");
  });

  it("refuses a push to a PR whose review failed the same place twice, until the lead settles it", () => {
    const fail = (head: string) => ({ authorAssociation: "MEMBER", body: `Review by sable of acme/app#10 at ${head.repeat(40)}: FAIL\n\nsrc/chat.ts:5: lost.` });
    const settled = { authorAssociation: "MEMBER", body: "Review loop on acme/app#10 settled by birch" };
    const push = (...comments: object[]) => {
      writeFileSync(join(dir, "reviews"), JSON.stringify(comments));
      return hook("git push origin looping");
    };
    expect(push(fail("a")).verdict).toBe("clear");
    const r = push(fail("a"), fail("b"));
    expect(r.verdict).toBe("refused");
    expect(r.stderr).toContain("Refused: looping's PR #10 is in a review loop: a finding at src/chat.ts:5 came back at bbbbbbbbb");
    expect(r.stderr).toContain("Review loop on acme/app#10 settled by LEAD-NAME");
    expect(push(fail("a"), fail("b"), settled).verdict).toBe("clear");
  });

  it.each(["plain", "no-pr", "never-pushed"])("says nothing about %s, which has nothing armed", (branch) => {
    expect(hook(`git push -u origin ${branch}`)).toEqual({ verdict: "clear", stderr: "", stdout: "" });
    expect(asked()).toHaveLength(1);
  });
});

describe("when it can't check, the push goes ahead and the agent is told so", () => {
  const note = (r: { stdout: string }) => {
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", additionalContext: out.systemMessage });
    expect(out.systemMessage).toContain("could not check this push");
    return out.systemMessage as string;
  };

  it.each([
    ["signed-out", "gh is signed out"],
    ["offline", "gh failed: error connecting to api.github.com"],
    ["garbage", "gh's answer couldn't be read"],
  ])("gh %s", (mode, reason) => {
    writeFileSync(join(dir, "mode"), mode);
    expect(note(hook("git push"))).toContain(reason);
  });

  it("gh missing", () => {
    expect(note(hook("git push", { path: noGh }))).toContain("gh isn't installed");
  });

  it("gh slow: gives up at its time limit, whatever number of branches is pushed", () => {
    writeFileSync(join(dir, "mode"), "slow");
    const start = Date.now();
    expect(note(hook("git push origin armed queued plain", { seconds: "0.5" }))).toContain("didn't answer in time");
    expect(Date.now() - start).toBeLessThan(15_000);
    expect(asked()).toHaveLength(1);
  });

  it.each([
    ["git push origin \"$BRANCH\"", "variable"],
    ["cd \"$WORKTREE\" && git push", "which checkout"],
    ["git worktree add ../new && cd ../new && git push", "which checkout"],
    ["git switch -c fresh && git push -u origin HEAD", "changes branch"],
    ["git push --all origin", "every branch"],
    ["git push origin \"armed", "quotes"],
  ])("%s", (command, reason) => {
    expect(note(hook(command))).toContain(reason);
    expect(asked()).toEqual([]);
  });

  it("still refuses when another push in the command is armed", () => {
    expect(hook("git push origin $B; git push origin armed").verdict).toBe("refused");
  });
});

describe("which branch a command pushes", () => {
  it.each([
    "git push -u origin HEAD",
    "git push origin +armed",
    "git push origin plain:armed",
    "git push origin HEAD:refs/heads/armed 2>&1 | tail -3",
    "git push https://github.com/acme/app armed",
    "git push git@github.com:acme/app.git armed",
    "git push -o ci.skip origin plain armed > push.log",
    "git merge origin/main && git push",
    "git commit -m \"$(cat <<'EOF'\nIt's done\nEOF\n)\" && git push",
    "# don't wait\ngit push",
    "git add -A &&\n  timeout 60 git -c push.default=current push \\\n  origin armed",
    "git checkout -- sub && git push",
    "(cd ../elsewhere && ls) && git push",
    "git switch plain && git push origin armed",
    "if git push; then echo ok; fi",
  ])("refuses: %s", (command) => {
    expect(hook(command).verdict).toBe("refused");
  });

  it("follows cd and git -C, not only the folder the agent is in", () => {
    const cwd = join(dir, "elsewhere");
    for (const c of ["cd ../repo && git push", `cd "${repo}/sub"; git push`, "git -C ../repo push"]) expect(hook(c, { cwd }).verdict).toBe("refused");
  });

  it("uses the branch's own push target when it has another name", () => {
    git("symbolic-ref", "HEAD", "refs/heads/local");
    git("config", "push.default", "upstream");
    try {
      expect(hook("git push").verdict).toBe("refused");
    } finally {
      git("config", "--unset", "push.default");
    }
  });

  it.each([
    "git stash push -m wip",
    "git commit -m \"fix; git push origin armed\"",
    "git commit -F - <<'EOF'\ngit push origin armed\nEOF",
    "echo git push origin armed",
    "git status # git push origin armed",
    "git push --dry-run",
    "git push --tags",
    "git push origin refs/tags/v1",
    "git push backup armed",
  ])("asks nothing about: %s", (command) => {
    expect(hook(command).verdict).toBe("clear");
    expect(asked()).toEqual([]);
  });

  it("lets input it can't read through", () => {
    expect(spawnSync(python, [script], { input: "not json", encoding: "utf8", env }).status).toBe(0);
  });
});

it("is registered as a Bash hook, with a time limit above its own", () => {
  const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
  const bash = settings.hooks.PreToolUse.find((h: { matcher: string }) => h.matcher === "Bash");
  expect(bash.hooks).toContainEqual({ command: 'python3 "$CLAUDE_PROJECT_DIR/scripts/no-armed-push.py"', timeout: 30, type: "command" });
});
