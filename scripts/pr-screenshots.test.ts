import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";
import { mkdtempSync } from "./temp-folder";

const script = fileURLToPath(new URL("./pr-screenshots.sh", import.meta.url));
const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitFixtureEnv(identity) }).trim();

function run(cwd: string, remote: string, ...args: string[]) {
  return runWith({}, cwd, remote, ...args);
}

// A `gh` that knows the PRs in FAKE_PRS (comma-separated), as `gh pr view N --json number` answers,
// and the open PRs of FAKE_HEAD in FAKE_OPEN (JSON), as `gh pr list --head BRANCH --jq FILTER` answers.
const ghBin = mkdtempSync(join(tmpdir(), "pr-shots-gh-"));
writeFileSync(
  join(ghBin, "gh"),
  `#!/bin/sh\necho "A new release of gh is available" >&2\n[ -n "$FAKE_GH_ERROR" ] && { echo "$FAKE_GH_ERROR" >&2; exit 1; }\nif [ "$2" = list ]; then while [ $# -gt 1 ]; do case "$1" in --head) head=$2 ;; --jq) filter=$2 ;; esac; shift; done; [ "$head" = "$FAKE_HEAD" ] || FAKE_OPEN='[]'; printf '%s' "$FAKE_OPEN" | jq -r "$filter"; exit; fi\ncase ",$FAKE_PRS," in *",$3,"*) echo "$3" ;; *) echo "GraphQL: Could not resolve to a PullRequest with the number of $3." >&2; exit 1 ;; esac\n`,
);
chmodSync(join(ghBin, "gh"), 0o755);

// The first bytes of a PNG, enough for the script's image check.
const png = (rest: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(rest)]);

function runWith(env: Record<string, string>, cwd: string, remote: string, ...args: string[]) {
  return execFileSync("bash", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: gitFixtureEnv({
      ...identity,
      PR_SCREENSHOTS_REMOTE: remote,
      PR_SCREENSHOTS_REPO: "o/r",
      FAKE_PRS: "1,2,12,34",
      ...env,
      PATH: `${ghBin}:${env.PATH ?? process.env.PATH}`,
    }),
  });
}

it("adds images under the PR's folder on one branch, keeping earlier folders, and prints raw links", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "before.png"), png("B"));
  writeFileSync(join(dir, "after.png"), png("A"));

  const first = run(work, remote, "12", join(dir, "before.png"));
  expect(first).toContain("![before](https://raw.githubusercontent.com/o/r/pr-screenshots/12/before.png)");
  const second = run(work, remote, "34", join(dir, "after.png"));
  expect(second).toContain("![after](https://raw.githubusercontent.com/o/r/pr-screenshots/34/after.png)");

  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots").split("\n")).toEqual(["12/before.png", "34/after.png"]);
  // Pushed as a fast-forward: the second commit sits on top of the first, nothing rewritten.
  expect(git(remote, "rev-list", "--count", "pr-screenshots")).toBe("2");
  // The working tree, index and current branch are untouched.
  expect(git(work, "status", "--porcelain")).toBe("");
  expect(git(work, "ls-remote", remote, "refs/heads/main")).toBe("");
});

it("builds on the remote tip without reading FETCH_HEAD, which another fetch in the same checkout can rewrite", () => {
  const { dir, remote, work } = emptyRemote();
  // A `git` on PATH that empties FETCH_HEAD after every fetch, as a concurrent fetch in the
  // same checkout does between this script's fetch and its next command.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n"${realGit}" "$@" || exit $?\nif [ "$1" = fetch ]; then : > "$("${realGit}" rev-parse --git-path FETCH_HEAD)"; fi\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  writeFileSync(join(dir, "one.png"), png("1"));
  writeFileSync(join(dir, "two.png"), png("2"));

  runWith(env, work, remote, "1", join(dir, "one.png"));
  runWith(env, work, remote, "2", join(dir, "two.png"));

  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots").split("\n")).toEqual(["1/one.png", "2/two.png"]);
  expect(git(remote, "rev-list", "--count", "pr-screenshots")).toBe("2");
});

it("refuses a PR number that isn't a number", () => {
  expect(() => run(tmpdir(), "/nonexistent", "../x", "a.png")).toThrow(expect.objectContaining({ status: 2 }));
});

function emptyRemote(dir = mkdtempSync(join(tmpdir(), "pr-shots-")), env: NodeJS.ProcessEnv = {}) {
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  const options = { env: gitFixtureEnv(env) };
  execFileSync("git", ["init", "-q", "--bare", remote], options);
  execFileSync("git", ["init", "-q", work], options);
  // The receiving side of a push reads only config files, so the fixture's environment can't turn its hooks off.
  git(remote, "config", "--local", "core.hooksPath", "/dev/null");
  git(work, "commit", "-q", "--allow-empty", "-m", "main");
  return { dir, remote, work };
}

it("initializes and pushes in the fixture without running inherited hooks", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-shots-"));
  const globalHooks = join(dir, "global-hooks");
  mkdirSync(globalHooks);
  for (const name of ["reference-transaction", "pre-push", "pre-receive"]) {
    writeFileSync(join(globalHooks, name), "#!/bin/sh\necho 'fixture inherited a global hook' >&2\nexit 1\n", { mode: 0o755 });
  }
  const globalConfig = join(dir, "global.gitconfig");
  git(dir, "config", "--file", globalConfig, "core.hooksPath", globalHooks);
  const template = join(dir, "git-template");
  mkdirSync(template);
  writeFileSync(join(template, "from-config"), "fixture template");
  git(dir, "config", "--file", globalConfig, "init.templateDir", template);
  const env = { GIT_CONFIG_GLOBAL: globalConfig };
  const { remote, work } = emptyRemote(dir, env);
  expect(existsSync(join(work, ".git", "from-config"))).toBe(true);
  const shot = join(dir, "shot.png");
  writeFileSync(shot, png("x"));

  runWith(env, work, remote, "12", shot);
  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots")).toBe("12/shot.png");
});

it("keeps fixture Git commands out of the inherited checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "pr-shots-parent-"));
  const foreign = join(root, "foreign");
  const fixture = join(root, "fixture");
  mkdirSync(foreign);
  mkdirSync(fixture);
  vi.stubEnv("GIT_DIR", join(foreign, ".git"));
  vi.stubEnv("GIT_WORK_TREE", foreign);
  vi.stubEnv("GIT_INDEX_FILE", join(foreign, "index"));
  try {
    const { remote, work } = emptyRemote(fixture);
    const shot = join(fixture, "shot.png");
    writeFileSync(shot, png("x"));
    run(work, remote, "12", shot);
    expect(git(work, "rev-parse", "--git-path", "index")).toBe(".git/index");
    expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots")).toBe("12/shot.png");
    expect(readdirSync(foreign)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refuses a number that isn't a PR in the repo, and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "shot.png"), png("x"));
  for (const pr of ["0", "012", "999"]) {
    expect(() => run(work, remote, pr, join(dir, "shot.png"))).toThrow(expect.objectContaining({ status: 2 }));
  }
  expect(git(remote, "branch", "--list")).toBe("");
});

it("says gh failed, not that the PR is missing, when gh can't answer", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "shot.png"), png("x"));
  expect(() => runWith({ FAKE_GH_ERROR: "HTTP 401: Bad credentials" }, work, remote, "12", join(dir, "shot.png"))).toThrow(
    expect.objectContaining({ status: 1, stderr: expect.stringContaining("couldn't check PR #12 with gh:\n  A new release of gh is available\n  HTTP 401: Bad credentials\n") }),
  );
  expect(git(remote, "branch", "--list")).toBe("");
});

it("names both identical screenshots and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  const narrow = join(dir, "after-760.png");
  const wide = join(dir, "after-1440.png");
  writeFileSync(narrow, png("same screenshot"));
  writeFileSync(wide, png("same screenshot"));

  expect(() => run(work, remote, "12", narrow, wide)).toThrow(
    expect.objectContaining({ status: 2, stderr: expect.stringContaining(`${narrow} and ${wide}`) }),
  );
  expect(git(remote, "branch", "--list")).toBe("");
});

it("names both screenshots in a filename collision and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  mkdirSync(join(dir, "narrow"));
  mkdirSync(join(dir, "wide"));
  const narrow = join(dir, "narrow", "after.png");
  const wide = join(dir, "wide", "after.png");
  writeFileSync(narrow, png("narrow screenshot"));
  writeFileSync(wide, png("wide screenshot"));

  expect(() => run(work, remote, "12", narrow, wide)).toThrow(
    expect.objectContaining({
      status: 2,
      stderr: expect.stringContaining(`${narrow} and ${wide} to the same path (12/after.png)`),
    }),
  );
  expect(git(remote, "branch", "--list")).toBe("");
});

it("accepts JPEG, GIF and WebP as well as PNG", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "a.jpg"), Buffer.from("ffd8ffe000104a464946000101", "hex"));
  writeFileSync(join(dir, "b.gif"), Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"));
  writeFileSync(join(dir, "c.webp"), Buffer.concat([Buffer.from("RIFF"), Buffer.from("24000000", "hex"), Buffer.from("WEBPVP8 ")]));
  run(work, remote, "12", join(dir, "a.jpg"), join(dir, "b.gif"), join(dir, "c.webp"));
  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots").split("\n")).toEqual(["12/a.jpg", "12/b.gif", "12/c.webp"]);
});

it("refuses a file that isn't an image, and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "notes.png"), "not an image");
  writeFileSync(join(dir, "sound.webp"), Buffer.concat([Buffer.from("RIFF"), Buffer.from("24000000", "hex"), Buffer.from("WAVEfmt ")]));
  writeFileSync(join(dir, "short.png"), Buffer.from("89504e47", "hex"));
  for (const file of ["/dev/null", join(dir, "notes.png"), join(dir, "missing.png"), join(dir, "sound.webp"), join(dir, "short.png")]) {
    expect(() => run(work, remote, "12", file)).toThrow(expect.objectContaining({ status: 2 }));
  }
  expect(git(remote, "branch", "--list")).toBe("");
});

it("refuses a file name that would break the link", () => {
  expect(() => run(tmpdir(), "/nonexistent", "12", "my shot (1).png")).toThrow(expect.objectContaining({ status: 2 }));
});

it("adds images under bead-<id>/ for a bead id, without asking gh about a PR", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "phone.png"), png("P"));
  const out = runWith({ FAKE_GH_ERROR: "gh should not be asked about a bead" }, work, remote, "yoke-0vwjv.2", join(dir, "phone.png"));
  expect(out).toContain("![phone](https://raw.githubusercontent.com/o/r/pr-screenshots/bead-yoke-0vwjv.2/phone.png)");
  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots")).toBe("bead-yoke-0vwjv.2/phone.png");
  expect(git(remote, "log", "-1", "--format=%s", "pr-screenshots")).toBe("Screenshots for bead yoke-0vwjv.2");
});

it("refuses a bead id of the wrong shape, and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  writeFileSync(join(dir, "shot.png"), png("x"));
  for (const id of ["yoke-", "Yoke-abc", "yoke-abc.", "yoke-abc/../x", "-abc"]) {
    expect(() => run(work, remote, id, join(dir, "shot.png")), id).toThrow(expect.objectContaining({ status: 2 }));
  }
  expect(git(remote, "branch", "--list")).toBe("");
});

it("takes the open PR of the branch it runs on when no number is given, and says which", () => {
  const { dir, remote, work } = emptyRemote();
  git(work, "checkout", "-q", "-b", "wren/new-look");
  writeFileSync(join(dir, "after.png"), png("A"));
  const open = [{ number: 2, isCrossRepository: true }, { number: 34, isCrossRepository: false }];
  const out = runWith({ FAKE_HEAD: "wren/new-look", FAKE_OPEN: JSON.stringify(open) }, work, remote, join(dir, "after.png"));
  expect(out).toBe("![after](https://raw.githubusercontent.com/o/r/pr-screenshots/34/after.png)\n");
  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots")).toBe("34/after.png");
});

it("asks for the number when the branch has no open PR, several, or there is no branch, and pushes nothing", () => {
  const { dir, remote, work } = emptyRemote();
  const shot = join(dir, "after.png");
  writeFileSync(shot, png("A"));
  git(work, "checkout", "-q", "-b", "wren/new-look");
  const refused = (open: number[], says: string) =>
    expect(() => runWith({ FAKE_HEAD: "wren/new-look", FAKE_OPEN: JSON.stringify(open.map((number) => ({ number, isCrossRepository: false }))) }, work, remote, shot)).toThrow(
      expect.objectContaining({ status: 2, stderr: expect.stringContaining(says) }),
    );
  refused([], "o/r has no open PR from wren/new-look: give the PR's number");
  refused([12, 34], "o/r has several open PRs (12, 34) from wren/new-look: give the PR's number");
  git(work, "checkout", "-q", "--detach");
  refused([12], "you aren't on a branch: give the PR's number");
  expect(git(remote, "branch", "--list")).toBe("");
});

it("refuses an empty number, and says gh failed when it can't look the branch up", () => {
  const { dir, remote, work } = emptyRemote();
  const shot = join(dir, "after.png");
  writeFileSync(shot, png("A"));
  expect(() => run(work, remote, "", shot)).toThrow(expect.objectContaining({ status: 2, stderr: expect.stringContaining("usage:") }));
  expect(() => runWith({ FAKE_GH_ERROR: "HTTP 401: Bad credentials" }, work, remote, shot)).toThrow(
    expect.objectContaining({ status: 1, stderr: expect.stringContaining("couldn't ask gh for the PR of ") }),
  );
  expect(git(remote, "branch", "--list")).toBe("");
});
