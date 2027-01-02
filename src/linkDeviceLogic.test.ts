import { expect, it } from "vitest";
import { countWords, overWords, projectName, rowWords, spacedCode, type LinkRow, type LinkRowState, type LinkView } from "./linkDeviceLogic";

const row = (state: LinkRowState, chunks: [number, number] | null = null): LinkRow => ({ name: null, state, chunks });
const view = (over: string | null, rows: LinkRow[] = [row("copied")]): LinkView => ({
  side: "new", code: null, confirmed: true, rows, copied: 1, no_list: false, met: true, list_failed: false, waiting: false, unreached: false, over, until: null, link_again: false,
});

it.each<[LinkRowState, string, boolean, string, boolean]>([
  // state, while it runs, with Try again, once it is over, with Try again
  ["unlisted", "Waiting", false, "Not copied", false],
  ["waiting", "Waiting", false, "Not copied", false],
  ["copying", "Copying", false, "Not copied", false],
  ["copied", "Copied", false, "Copied", false],
  ["held", "Already on this Mac", false, "Already on this Mac", false],
  ["failed", "Didn't finish", true, "Didn't finish", false],
  ["unsaved", "Didn't finish. It couldn't be saved on this Mac", true, "Didn't finish. It couldn't be saved on this Mac", false],
  ["ask_host", "Can't be copied. Ask the project's Owner to confirm this Mac. Older messages may stay on your other Mac only", false, "Can't be copied. Ask the project's Owner to confirm this Mac. Older messages may stay on your other Mac only", false],
  ["removed", "Can't be copied. This Mac was removed from the project", false, "Can't be copied. This Mac was removed from the project", false],
  ["not_member", "Can't be copied. Yoke's server says you're no longer in this project", false, "Can't be copied. Yoke's server says you're no longer in this project", false],
  ["other_server", "Can't be copied. This project is on a server this Mac doesn't use", false, "Can't be copied. This project is on a server this Mac doesn't use", false],
])("says how a project that is %s stands", (state, running, retry, over, retryOver) => {
  expect(rowWords(row(state), false, "new")).toMatchObject({ text: running, retry });
  expect(rowWords(row(state), true, "new")).toMatchObject({ text: over, retry: retryOver });
});

it("says how far a project has got, and spaces a code", () => {
  expect(rowWords(row("copying", [3, 8]), false, "new").text).toBe("Copying, 3 of 8");
  expect(spacedCode("012345")).toBe("012 345");
});

it("names a project by its place until its name is known", () => {
  const rows = [row("copied"), { ...row("copied"), name: "Orchard" }, row("waiting")];
  expect([0, 1, 2].map((i) => projectName(rows, i))).toEqual(["Project 1 of 3", "Orchard", "Project 3 of 3"]);
});

it("counts only the copied, and nothing before there is a list", () => {
  expect(countWords(view(null, [row("copied"), row("held")]))).toBe("1 of 2 projects copied");
  expect(countWords(view(null, [row("copied")]))).toBe("1 of 1 project copied");
  expect(countWords({ ...view(null, []), no_list: true })).toBeNull();
});

it("says how each link ended", () => {
  expect(overWords(view("finished")).title).toBe("Your Macs are linked");
  expect(overWords(view("finished", [])).title).toBe("Nothing to copy");
  expect(overWords(view("finished", [])).say).toBe("Your other Mac has no projects you were invited to.");
  expect(overWords({ ...view("finished", []), side: "old" }).say).toBe("This Mac has no projects you were invited to.");
  expect(overWords(view("locked")).say).toBe("3 codes didn't match or weren't confirmed. Try again in an hour.");
  expect(overWords(view("mismatch")).say).toBe("The codes don't match. Someone may be in the way.");
  expect(overWords(view("replaced"))).toEqual({ title: "The code changed", say: "Press Link again, then compare the new code on both Macs." });
  expect(overWords(view("too_many_tries")).say).toBe("Too many tries. Try again in half an hour.");
  const all = ["cancelled", "mismatch", "by_other", "not_confirmed", "no_answer", "no_open", "expired", "too_many_tries", "too_many_projects", "unreadable", "locked", "count_unreadable", "too_many_codes", "broken"];
  const said = all.map((o) => overWords(view(o)));
  expect(said.every((s) => s.title === "Linking stopped" && s.say)).toBe(true);
  expect(new Set(said.map((s) => s.say)).size).toBe(all.length);
});

it("on the old Mac names the new one, and offers no try there", () => {
  const said = (state: LinkRowState) => rowWords(row(state), false, "old");
  expect(said("held").text).toBe("Already on your new Mac");
  expect(said("unsaved")).toMatchObject({ text: "Didn't finish. It couldn't be saved on your new Mac", retry: false });
  expect(said("failed").retry).toBe(false);
  expect(said("ask_host").text).toBe("Can't be copied. Ask the project's Owner to confirm your new Mac. Older messages may stay on this Mac only");
  expect(said("removed").text).toBe("Can't be copied. Your new Mac was removed from the project");
  expect(said("other_server").text).toBe("Can't be copied. This project is on a server your new Mac doesn't use");
});
