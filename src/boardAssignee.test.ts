// @vitest-environment happy-dom
import { onUsed } from "./called";
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { optionTexts, peopleBox, peoplePicker, removePerson, selectPerson, selectedPerson } from "./boardPeopleTestHelpers";

const openDialog = vi.fn();
vi.mock("./components/dialogs", () => ({ openDialog: (...a: unknown[]) => openDialog(...a) }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null as string | null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); openDialog.mockClear(); });

async function setup(over: Partial<typeof task> = {}, members: { id: string; name: string; admitted: boolean }[] = [], guest = false, host = "DROdio") {
  let bead = { ...task, ...over };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    // Copies, as a reply over IPC is: the board's own edits never reach "bd".
    if (cmd === "beads_list") return [{ ...bead }];
    if (cmd === "bead_show") return { bead: { ...bead }, comments: [] };
    if (cmd === "host_name") return host;
    if (cmd === "room_view") return members.length ? { online: true, members, held: [] } : null;
    if (cmd === "bead_write") {
      const write = args!.write as { kind: string; assignee: string };
      if (write.kind === "assignee") bead = { ...bead, assignee: write.assignee || null };
      return "DROdio";
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card, .epic")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-rows")).not.toBeNull());
  const pick = () => el.querySelector<HTMLElement>(".drawer .arci-row-r");
  return { el, call, pick, renameFromBoard: (title: string) => { bead = { ...bead, title }; } };
}

it("offers the host and + Invite people while the host is the only person", async () => {
  const { pick } = await setup();
  await vi.waitFor(() => expect(optionTexts(pick())).toEqual(["DROdio", "+ Invite people"]));
  expect(selectedPerson(pick())).toBeUndefined();
});

it("keeps the draft, caret and keyboard choice when a poll redraws the picker", async () => {
  const { pick: row, call, renameFromBoard } = await setup({}, [{ id: "1", name: "Bo", admitted: true }]);
  const pick = () => peopleBox(row());
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("Bo"));
  const first = pick()!;
  first.focus();
  first.value = "o";
  first.setSelectionRange(0, 1, "backward");
  first.dispatchEvent(new Event("input"));
  first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  const choice = first.getAttribute("aria-activedescendant");
  expect(choice).toMatch(/-Bo$/);

  renameFromBoard("Renamed during the poll");
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(pick()).not.toBe(first));
  expect(document.activeElement).toBe(pick());
  expect(pick()!.value).toBe("o");
  expect(pick()!.selectionStart).toBe(0);
  expect(pick()!.selectionEnd).toBe(1);
  expect(pick()!.selectionDirection).toBe("backward");
  expect(pick()!.getAttribute("aria-activedescendant")).toBe(choice);
  pick()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", {
    id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "Bo" },
  }));
});

it("assigns the task to the person picked, with an Undo", async () => {
  const { pick, call, el } = await setup();
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("DROdio"));
  selectPerson(pick(), "DROdio");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "DROdio" } }));
  await vi.waitFor(() => expect(el.textContent).toContain("Assigned to DROdio."));
  expect(counted).toEqual(["task_changed"]);
  expect(selectedPerson(pick())).toBe("DROdio");
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "" } }));
});

it("+ Invite people opens the invite and leaves the assignee as it was", async () => {
  const { pick, call } = await setup();
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("+ Invite people"));
  selectPerson(pick(), "+ Invite people", "");
  await vi.waitFor(() => expect(openDialog).toHaveBeenCalledWith("invite", "p"));
  expect(selectedPerson(pick())).toBeUndefined();
  expect(call).not.toHaveBeenCalledWith("bead_write", expect.objectContaining({ write: expect.objectContaining({ kind: "assignee" }) }));
});

it("lists the room's admitted people instead of the invite", async () => {
  const { pick } = await setup({}, [{ id: "1", name: "Sam", admitted: true }, { id: "2", name: "Kim", admitted: false }]);
  await vi.waitFor(() => expect(optionTexts(pick())).toEqual(["DROdio", "Sam"]));
});

it("shows who has the task as a pill with no box, and its x unassigns them and brings the box back", async () => {
  const { pick, call } = await setup({ assignee: "cl-106" }, [{ id: "1", name: "Sam", admitted: true }]);
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("cl-106"));
  expect(peopleBox(pick())).toBeNull();
  removePerson(pick(), "cl-106");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "" } }));
  await vi.waitFor(() => expect(peopleBox(pick())?.readOnly).toBe(false));
  // The row stays where it was, with its letter and label.
  expect(pick()!.querySelector(".arci-r")?.textContent).toBe("R");
  expect(pick()!.querySelector(".arci-row-label")?.textContent).toBe("Responsible");
  expect(optionTexts(pick())).toEqual(["DROdio", "Sam"]);
});

it("a guest sees who has the task, not a picker", async () => {
  const { el, pick } = await setup({ assignee: "Sam" }, [], true);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")?.textContent).toContain("Sam"));
  expect(pick()!.querySelector(".task-people-picker, input")).toBeNull();
});

it("Undo puts back the person who had the task before", async () => {
  const { pick, call, el } = await setup({ assignee: "cl-106" });
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("cl-106"));
  removePerson(pick(), "cl-106");
  await vi.waitFor(() => expect(el.textContent).toContain("No one is assigned now."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "cl-106" } }));
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("cl-106"));
});

it("waits while a pick is saved, and puts back what bd held if it fails", async () => {
  const { pick, call, el } = await setup();
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("DROdio"));
  const original = call.getMockImplementation()!;
  let fail: (e: unknown) => void = () => {};
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) =>
    cmd === "bead_write" ? new Promise((_, rej) => (fail = rej)) : original(cmd, args)) as never);
  selectPerson(pick(), "DROdio");
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("DROdio"));
  expect(peoplePicker(pick())!.querySelector<HTMLButtonElement>('button[aria-label="Remove DROdio from Responsible"]')!.disabled).toBe(true);
  fail({ kind: "failed", message: "bd is busy" });
  await vi.waitFor(() => expect(peopleBox(pick())?.readOnly).toBe(false));
  expect(selectedPerson(pick())).toBeUndefined();
  expect(el.textContent).toContain("Couldn't change task-1: the task list is busy with another change. Try again in a moment.");
  expect(el.textContent).not.toContain("bd is busy");
});

it("the host can pick an assignee for a task already in progress", async () => {
  const { pick } = await setup({ assignee: null, status: "in_progress" });
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("DROdio"));
});

it("shows an assignee whose name differs only in case as the person it is", async () => {
  const { pick } = await setup({ assignee: "drodio" });
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("DROdio"));
});

it("spells a member's name as they do, and gives the task to the name the project has", async () => {
  const { pick, call } = await setup({}, [{ id: "1", name: "Bo", admitted: true }, { id: "2", name: "drodio", admitted: true }], false, "Ana");
  await vi.waitFor(() => expect(optionTexts(pick())).toEqual(["Ana", "Bo", "DROdio"]));
  selectPerson(pick(), "DROdio");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "drodio" } }));
  await vi.waitFor(() => expect(pick()?.textContent).toContain("DROdio"));
  expect(pick()?.textContent).not.toMatch(/drodio/);
});

it("an epic can be given someone Responsible, and has them taken off again, with no Start now", async () => {
  const { pick, call, el } = await setup({ issue_type: "epic" });
  await vi.waitFor(() => expect(optionTexts(pick())).toContain("DROdio"));
  expect(el.querySelector(".drawer .start-task")).toBeNull();
  selectPerson(pick(), "DROdio");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "DROdio" } }));
  await vi.waitFor(() => expect(selectedPerson(pick())).toBe("DROdio"));
  removePerson(pick(), "DROdio");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "" } }));
  await vi.waitFor(() => expect(peopleBox(pick())).not.toBeNull());
  expect(el.querySelector(".drawer .start-task")).toBeNull();
});
