import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
const text = read("AGENTS.md");
const prose = text.split(/\s+/).join(" ");

it("keeps a blank line between the 'What leaves the Mac' bullets, so edits to neighbours merge cleanly", () => {
  const section = text.split(/^## What leaves the Mac, and how$/m)[1]?.split(/^## /m)[0] ?? "";
  const lines = section.split("\n");
  const bullets = lines.filter((l) => l.startsWith("- ")).length;
  // Git treats changes on touching lines as one conflict; one unchanged line between them merges.
  const touching = lines.filter((l, i) => l.startsWith("- ") && lines[i + 1]?.startsWith("- ")).map((l) => l.slice(0, 40));
  expect(bullets).toBeGreaterThan(10);
  expect(touching).toEqual([]);
});

it("keeps every line short enough for edits to different sentences to merge cleanly", () => {
  // Git merges by line, so two edits to one long line conflict. Put the next sentence on its own
  // line, indented like the text above it, so it stays in the same bullet or paragraph.
  const long = text.split("\n").filter((l) => l.length > 2000).map((l) => `${l.length} characters: ${l.slice(0, 60)}`);
  expect(long).toEqual([]);
});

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
  // An entry's sentences sit on lines of their own, indented under its first.
  const entries = text.replace(/\n {2,}(?=\S)/g, " ").split("\n");
  const about = (words: string) => entries.filter((l) => l.includes(words)).map((l) => l.split(":**")[0]);
  for (const words of ["`OfferAgent`", "`WithdrawAgent`", "`remove_agent`", "Owner's own login"]) expect(about(words), words).toEqual(["- **Owners' own agents"]);
  expect(prose).toContain("joins at once, with a line in the project's audit log, and nobody approves it");
  for (const old of ["records that agent as approved for that member", "Approve of its first join"]) expect(prose).not.toContain(old);
});
