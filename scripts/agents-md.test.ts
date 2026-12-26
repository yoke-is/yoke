import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
const section = (text: string, heading: string) => text.split(new RegExp(`^## ${heading}$`, "m"))[1]?.split(/^## /m)[0] ?? "";

// Many PRs edit these lists at once. Git treats changes on touching lines as one conflict;
// one unchanged line between two items lets edits to neighbours merge.
it.each([
  ["AGENTS.md", "Definition of done", 5],
  ["AGENTS.md", "How we work", 10],
  ["AGENTS.md", "What leaves the Mac, and how", 10],
  ["REVIEW.md", "Rules a change must keep", 10],
])("keeps a blank line between the items of %s's '%s'", (file, heading, least) => {
  const lines = section(read(file), heading).split("\n");
  const item = (l: string) => /^(- |\d+\. )/.test(l);
  const touching = lines.filter((l, i) => item(l) && lines[i - 1] !== "" && !lines[i - 1].startsWith("<!--")).map((l) => l.slice(0, 40));
  expect(lines.filter(item).length).toBeGreaterThan(least);
  expect(touching).toEqual([]);
});

// A numbered rule makes every new rule the next number, so two PRs that each add one clash.
it("leaves REVIEW.md's rules unnumbered", () => {
  const numbered = section(read("REVIEW.md"), "Rules a change must keep").split("\n").filter((l) => /^\d+\. /.test(l));
  expect(numbered).toEqual([]);
});

const text = read("AGENTS.md");
const prose = text.split(/\s+/).join(" ");

// These run here and not in the Rust tests, which would have to embed AGENTS.md: a change to it alone
// would then run the merge queue's macOS legs (scripts/ci/needs-macos.sh).
it("gives the agent-chat command the Rust test runs against a stand-in remote", () => {
  const command = text.split("```sh\n")[1]?.split("```")[0];
  // On a deliberate change, copy the new block into the fixture; src-tauri/src/chat.rs runs it.
  expect(command).toBe(read("test-fixtures/agents-md-command.sh"));
});

it("tells agents how to name work in messages a person reads", () => {
  for (const rule of ["In every message a person reads", "task-760w.1", "never raw `yoke-xxxx`"]) expect(text).toContain(rule);
});

it("keeps needs-you for what only a person can do", () => {
  for (const rule of [
    "`needs-you` is only for: spending money",
    "against this list rather than re-posting its ask",
    "work at or above the asking threshold above, or one of the irreversible actions above",
    "BLOCKED on tooling",
  ]) expect(prose).toContain(rule);
  expect(prose).not.toContain("`needs-you` is for five things only");
});

it("merges below the configured threshold and waits for approval above it", () => {
  for (const rule of [
    "Below the configured threshold, merge without asking",
    "Unblock: approve merging",
    "wait for the host's approval before queueing or merging",
  ]) expect(text).toContain(rule);
});

it("asks about a deletion or a migration only when it can't be undone, and leaves the rest to the Autonomy policy", () => {
  for (const rule of [
    "Other irreversible actions still ask: direct pushes to main, force-pushing, deleting data or branches that can't be recovered,",
    "A database migration or a deletion that can be undone or rebuilt (a merged branch, a cache, build output) follows the Autonomy policy",
    "A migration that loses data for good, or that has no way back, asks.",
    "sending anything off this machine other than authorized PR work, spending money, changing the license",
  ]) expect(prose).toContain(rule);
  expect(prose).not.toContain("deleting data or branches, running migrations");
});

it("describes an Owner's own agent once, joining with no approval by the host", () => {
  const about = (words: string) => text.split("\n").filter((l) => l.includes(words)).map((l) => l.split(":**")[0]);
  for (const words of ["`OfferAgent`", "`WithdrawAgent`", "`remove_agent`", "Owner's own login"]) expect(about(words), words).toEqual(["- **Owners' own agents"]);
  expect(prose).toContain("joins at once, with a line in the project's audit log, and nobody approves it");
  for (const old of ["records that agent as approved for that member", "Approve of its first join"]) expect(prose).not.toContain(old);
});
