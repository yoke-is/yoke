// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { ArciLists } from "./arciNotice";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const members = [{ id: "a", name: "Ana", admitted: true, role: "owner" }, { id: "c", name: "Cy", admitted: true, role: "viewer" }, { id: "w", name: "Wren", admitted: false, role: "viewer" }];
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(guest = false, fail = false, informed: string[] = [], issue_type = "task") {
  let lists: Record<string, ArciLists> = { "demo-1": { consulted: ["fern"], informed } };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...task, issue_type }];
    if (cmd === "bead_show") return { bead: { ...task, issue_type }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, hold: false, members, held: [] };
    if (cmd === "accountable_list") return { "demo-1": "Ana" };
    if (cmd === "arci_lists") return structuredClone(lists);
    if (cmd === "arci_list_set") {
      if (fail) throw { kind: "invalid", message: "nope" };
      const { bead, list, names, agents = {} } = args as { bead: string; list: "consulted" | "informed"; names: string[]; agents?: Record<string, string> };
      const before = lists[bead];
      const saved = {
        ...before,
        [list]: names,
        ...(list === "informed" ? { informed_agents: Object.fromEntries(Object.entries({ ...before.informed_agents, ...agents }).filter(([name]) => names.includes(name))) } : {}),
      };
      lists = { ...lists, [bead]: saved };
      return saved;
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true), undefined, undefined, undefined, undefined, undefined, () => ["fern", "cl-106"], () => new Map([["fern", "fern"], ["cl-106", "worker-106"]]));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")).not.toBeNull());
  if (!guest) await vi.waitFor(() => expect(el.querySelector(".drawer .arci-consulted .arci-chip")).not.toBeNull());
  const list = (which: string) => el.querySelector<HTMLElement>(`.drawer .arci-${which}`);
  const chips = (which: string) => [...(list(which)?.querySelectorAll(".arci-chip") ?? [])].map((c) => c.firstChild?.textContent);
  const add = (which: string) => list(which)!.querySelector<HTMLSelectElement>("select.arci-add")!;
  return { el, call, list, chips, add };
}

it("shows Consulted and Informed, offering people and agents not already listed", async () => {
  const { chips, add, list } = await setup();
  expect(chips("consulted")).toEqual(["fern"]);
  expect(chips("informed")).toEqual([]);
  expect([...add("consulted").options].map((o) => o.textContent)).toEqual(["Add…", "DROdio", "Ana", "Cy", "cl-106"]);
  expect([...add("informed").options].map((o) => o.textContent)).toEqual(["Add…", "DROdio", "Ana", "Cy", "fern", "cl-106"]);
  // Ana, a guest who is Accountable, is told in their own Yoke.
  expect(list("informed")!.querySelector(".arci-note")).toBeNull();
});

it("names someone on the Informed list whom the host hasn't let in, as they aren't told", async () => {
  const { list } = await setup(false, false, ["Cy", "Wren"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Wren isn't told.");
});

it("doesn't say anyone is told of an epic, as no one is", async () => {
  const { list } = await setup(false, false, ["DROdio", "Cy"], "epic");
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Yoke tells people about tasks, not epics, for now.");
});

it("adding and removing save the whole list through Yoke, never bd, with an Undo", async () => {
  const { call, add, chips, el, list } = await setup();
  add("informed").value = "cl-106";
  add("informed").dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: ["cl-106"], agents: { "cl-106": "worker-106" } }));
  await vi.waitFor(() => expect(el.textContent).toContain("cl-106 is Informed now."));
  expect(chips("informed")).toEqual(["cl-106"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Yoke tells cl-106 in chat.");
  list("consulted")!.querySelector<HTMLButtonElement>("button.arci-remove")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: [] }));
  await vi.waitFor(() => expect(el.textContent).toContain("Removed from Consulted."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === "Undo").at(-1)!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern"] }));
  list("informed")!.querySelector<HTMLButtonElement>("button.arci-remove")!.click();
  await vi.waitFor(() => expect(chips("informed")).toEqual([]));
  await vi.waitFor(() => expect(el.textContent).toContain("Removed from Informed."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === "Undo").at(-1)!.click();
  await vi.waitFor(() => expect(list("informed")!.querySelector(".arci-note")?.textContent).toBe("Yoke tells cl-106 in chat."));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
});

it("a refused change puts the list back and says why", async () => {
  const { add, chips, el } = await setup(false, true);
  add("consulted").value = "Ana";
  add("consulted").dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't change who is Consulted on task-1: nope"));
  expect(chips("consulted")).toEqual(["fern"]);
});

it("a guest's board, which doesn't hold the lists, shows neither row", async () => {
  const { el, call } = await setup(true);
  expect(el.querySelector(".drawer .arci-list")).toBeNull();
  expect(call.mock.calls.some(([cmd]) => cmd === "arci_lists")).toBe(false);
});
