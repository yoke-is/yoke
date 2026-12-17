// @vitest-environment happy-dom
// Who is Accountable stays the same for everyone: Undo puts back what the host had, a change that
// was already made offers no Undo, and the host's open task picks up a guest's change.
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { optionTexts, selectPerson, selectedPerson } from "./boardPeopleTestHelpers";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true, joined: { access: "collaborator" } } }));

const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const members = [{ id: "a", name: "Ana", admitted: true, role: "owner" }, { id: "s", name: "Sam", admitted: true, role: "collaborator" }];
afterEach(() => { stopBoard(); document.body.replaceChildren(); vi.useRealTimers(); });

async function setup(answer: (args: Record<string, unknown>) => unknown, picks: () => Record<string, string> = () => ({})) {
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...task }];
    if (cmd === "bead_show") return { bead: { ...task }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, hold: false, members, held: [] };
    if (cmd === "accountable_list") return picks();
    if (cmd === "accountable_set") return answer(args!);
    return null;
  });
  const el = boardView({ id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "p" } } as never, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLInputElement>(".drawer input.accountable-pick");
  await vi.waitFor(() => expect(optionTexts(acc())).toEqual(["DROdio", "Ana", "Sam"]));
  return { el, call, acc };
}
const undo = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo");

it("a choice someone had already made offers no Undo that could take theirs away", async () => {
  const { el, acc } = await setup(() => ({ changed: false, before: "Sam" }));
  selectPerson(acc(), "Sam");
  await vi.waitFor(() => expect(el.textContent).toContain("Sam was already Accountable."));
  expect(undo(el)).toBeUndefined();
});

it("Undo puts back what the host had, not what this window last showed", async () => {
  const { el, acc, call } = await setup(() => ({ changed: true, before: "Ana", version: 4 }));
  selectPerson(acc(), "Sam");
  await vi.waitFor(() => expect(el.textContent).toContain("Sam is Accountable now."));
  undo(el)!.click();
  // Only if it's still Sam: an Undo never takes away a change someone made since.
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "Ana", expect: "Sam", expect_member: "s", version: 4 }));
});

it("an Undo the host refuses, because someone changed it since, shows who it is now", async () => {
  let picks: Record<string, string> = {};
  const { el, acc } = await setup((args) => {
    if (args.version !== undefined) throw { kind: "invalid", message: "Someone changed who is Accountable since: it's Ana now" };
    return { changed: true, before: "", version: 1 };
  }, () => picks);
  selectPerson(acc(), "Sam");
  await vi.waitFor(() => expect(el.textContent).toContain("Sam is Accountable now."));
  picks = { "demo-1": "Ana" };
  undo(el)!.click();
  await vi.waitFor(() => expect(el.textContent).toContain("it's Ana now"));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Ana"));
});

it("the host's open task shows a change a guest made, at the next poll", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let picks: Record<string, string> = {};
  const { acc } = await setup(() => ({ changed: true, before: "" }), () => picks);
  expect(selectedPerson(acc())).toBe("DROdio (project owner)");
  picks = { "demo-1": "Sam" };
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Sam"));
});

it("a pick made from a stale view is refused, and the window shows who it is now", async () => {
  const picks: Record<string, string> = {};
  const { el, acc, call } = await setup((args) => {
    if (args.expect !== (picks["demo-1"] ?? "")) throw { kind: "invalid", message: `Someone changed who is Accountable since: it's ${picks["demo-1"]} now` };
    return { changed: true, before: args.expect };
  }, () => picks);
  // Someone made Sam Accountable after this window last read the picks.
  picks["demo-1"] = "Sam";
  selectPerson(acc(), "Ana");
  await vi.waitFor(() => expect(el.textContent).toContain("it's Sam now"));
  expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "Ana", member: "a", expect: "" });
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Sam"));
});

it("a host whose Yoke can't check an Undo first gets no Undo offered", async () => {
  const { el, acc } = await setup(() => ({ changed: true, undo: false }));
  selectPerson(acc(), "Sam");
  await vi.waitFor(() => expect(el.textContent).toContain("Sam is Accountable now."));
  expect(undo(el)).toBeUndefined();
});
