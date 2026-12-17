// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { optionTexts, selectPerson, selectedPeople, shownPeople } from "./boardPeopleTestHelpers";
import type { ArciEntry } from "./arciPeople";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({
  state: { relayUp: true },
  call: vi.fn(async (cmd: string, args?: { photo?: string }) => (cmd === "person_photo" && args?.photo === "https://img.example/ana" ? "data:image/png;base64,QU5B" : null)),
  render: vi.fn(),
}));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const members = [{ id: "a", name: "Ana", admitted: true, role: "owner" }, { id: "c", name: "Cy", admitted: true, role: "viewer" }, { id: "w", name: "Wren", admitted: false, role: "viewer" }];
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(guest = false, fail = false, informed: ArciEntry[] = [], issue_type = "task", people: typeof members = members) {
  let lists: Record<string, { consulted?: ArciEntry[]; informed?: ArciEntry[] }> = { "demo-1": { consulted: ["fern"], informed } };
  let roomMembers = people;
  const member_names: Record<string, string[]> = {};
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...task, issue_type }];
    if (cmd === "bead_show") return { bead: { ...task, issue_type }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, hold: false, members: roomMembers, member_names, held: [] };
    if (cmd === "accountable_list") return { "demo-1": "Ana" };
    if (cmd === "arci_lists") return structuredClone(lists);
    if (cmd === "arci_list_set") {
      if (fail) throw { kind: "invalid", message: "nope" };
      lists = { ...lists, [args!.bead as string]: { ...lists[args!.bead as string], [args!.list as string]: args!.names as ArciEntry[] } };
      return "DROdio";
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true), undefined, undefined, undefined, undefined, undefined, () => ["fern", "cl-106"]);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")).not.toBeNull());
  if (!guest) await vi.waitFor(() => expect(el.querySelector(".drawer .arci-consulted .arci-chip")).not.toBeNull());
  const list = (which: string) => el.querySelector<HTMLElement>(`.drawer .arci-${which}`);
  const consulted = () => list("consulted")!.querySelector<HTMLInputElement>('input[aria-label="Consulted"]');
  const consultedNames = () => selectedPeople(list("consulted"));
  const informedAdd = () => list("informed")!.querySelector<HTMLSelectElement>("select.arci-add")!;
  const informedNames = () => [...list("informed")!.querySelectorAll(".arci-chip")].map((chip) => (chip as HTMLElement).dataset.label);
  const rename = async (id: string, name: string) => {
    const old = roomMembers.find((m) => m.id === id)?.name;
    if (old) (member_names[id] ??= []).push(old);
    roomMembers = roomMembers.map((m) => m.id === id ? { ...m, name } : m);
    await openBead("demo-1");
  };
  return { el, call, list, consulted, consultedNames, informedAdd, informedNames, rename };
}

it("keeps the selected member on both lists after they rename", async () => {
  const { call, consulted, consultedNames, informedAdd, informedNames, rename } = await setup();
  selectPerson(consulted(), "Ana");
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Ana"]));
  const add = informedAdd();
  add.value = [...add.options].find((o) => o.textContent === "Ana")!.value;
  add.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(informedNames()).toEqual(["Ana"]));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "a", name: "Ana" }] }));
  expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: [{ id: "a", name: "Ana" }] });

  await rename("a", "Anika");
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Anika"]));
  expect(informedNames()).toEqual(["Anika"]);
});

it("follows a legacy name through a recorded rename when it identifies one person", async () => {
  const { informedNames, rename } = await setup(false, false, ["Ana"]);
  expect(informedNames()).toEqual(["Ana"]);
  await rename("a", "Anika");
  await vi.waitFor(() => expect(informedNames()).toEqual(["Anika"]));
});

it("shows Consulted and Informed, offering people and agents not already listed", async () => {
  const { consulted, consultedNames, informedAdd, informedNames, list } = await setup();
  expect(consultedNames()).toEqual(["fern"]);
  expect(informedNames()).toEqual([]);
  expect(optionTexts(consulted())).toEqual(["DROdio", "Ana", "Cy", "cl-106"]);
  expect([...informedAdd().options].map((o) => o.textContent)).toEqual(["Add…", "DROdio", "Ana", "Cy", "fern", "cl-106"]);
  // Ana, a guest who is Accountable, is told in their own Yoke.
  expect(list("informed")!.querySelector(".arci-note")).toBeNull();
});

it("names someone on the Informed list whom the host hasn't let in, as they aren't told", async () => {
  const { list } = await setup(false, false, ["Cy", "Wren"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Wren isn't told yet: Yoke tells only the project's people for now.");
});

it("doesn't say anyone is told of an epic, as no one is", async () => {
  const { list } = await setup(false, false, ["DROdio", "Cy"], "epic");
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Yoke tells people about tasks, not epics, for now.");
});

it("adding and removing save the whole list through Yoke, never bd, with an Undo", async () => {
  const { call, informedAdd, informedNames, el, list } = await setup();
  informedAdd().value = [...informedAdd().options].find((o) => o.textContent === "cl-106")!.value;
  informedAdd().dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: ["cl-106"] }));
  await vi.waitFor(() => expect(el.textContent).toContain("cl-106 is Informed now."));
  expect(informedNames()).toEqual(["cl-106"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("cl-106 isn't told yet: Yoke tells only the project's people for now.");
  list("consulted")!.querySelector<HTMLButtonElement>('button[aria-label="Remove fern from Consulted"]')!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: [] }));
  await vi.waitFor(() => expect(el.textContent).toContain("Removed from Consulted."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === "Undo").at(-1)!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern"] }));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
});

it("a refused change puts the list back and says why", async () => {
  const { consulted, consultedNames, el } = await setup(false, true);
  selectPerson(consulted(), "Ana");
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't change who is Consulted on task-1: nope"));
  expect(consultedNames()).toEqual(["fern"]);
});

it("a guest's board, which doesn't hold the lists, shows neither row", async () => {
  const { el, call } = await setup(true);
  expect(el.querySelector(".drawer .arci-list")).toBeNull();
  expect(call.mock.calls.some(([cmd]) => cmd === "arci_lists")).toBe(false);
});

it("tells two people with one name apart in Consulted and Informed, and saves the one picked", async () => {
  const namesakes = [{ id: "user_2x1111", name: "Sam", admitted: true, role: "owner" }, { id: "user_2x2222", name: "Sam", admitted: true, role: "collaborator" }, { id: "user_2x3333", name: "sam", admitted: true, role: "collaborator" }];
  const { call, consulted, consultedNames, informedAdd, informedNames, list } = await setup(false, false, [], "task", namesakes);
  const offered = ["Sam (Owner)", "Sam (Collaborator, …2222)", "sam (Collaborator, …3333)"];
  expect(optionTexts(consulted()).filter((t) => t.toLowerCase().startsWith("sam"))).toEqual(offered);
  expect([...informedAdd().options].map((o) => o.textContent).filter((t) => t!.toLowerCase().startsWith("sam"))).toEqual(offered);

  selectPerson(consulted(), "Sam (Collaborator, …2222)");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "user_2x2222", name: "Sam" }] }));
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Sam (Collaborator, …2222)"]));

  const add = informedAdd();
  add.value = [...add.options].find((o) => o.textContent === "Sam (Owner)")!.value;
  add.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: [{ id: "user_2x1111", name: "Sam" }] }));
  await vi.waitFor(() => expect(informedNames()).toEqual(["Sam (Owner)"]));
  // Their pills say which Sam each is, beside the face, not only in the tooltip.
  expect(shownPeople(list("consulted"))).toEqual(["fern", "Sam (Collaborator, …2222)"]);
  expect(shownPeople(list("informed"))).toEqual(["Sam (Owner)"]);
});

it("tells a saved person who left apart from a member who has their name", async () => {
  const people = [{ id: "user_2x1111", name: "Sam", admitted: true, role: "collaborator" }];
  const { informedNames, list } = await setup(false, false, [{ id: "user_2x9999", name: "Sam" }, { id: "user_2x1111", name: "Sam" }], "task", people);
  await vi.waitFor(() => expect(informedNames()).toEqual(["Sam (left)", "Sam (Collaborator)"]));
  expect(shownPeople(list("informed"))).toEqual(["Sam (left)", "Sam (Collaborator)"]);
});

it("shows each person as a pill with their face and name, and its x removes only that person", async () => {
  const withPhoto = [{ ...members[0], photo: "https://img.example/ana" }, members[1], members[2]];
  const { call, consulted, consultedNames, list, el } = await setup(false, false, [], "task", withPhoto as typeof members);
  selectPerson(consulted(), "Ana");
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Ana"]));
  // Ana's photo is read once, then drawn at the next redraw.
  await openBead("demo-1");
  await vi.waitFor(() => expect(list("consulted")!.querySelector(".arci-chip img")?.getAttribute("src")).toBe("data:image/png;base64,QU5B"));
  const pills = [...list("consulted")!.querySelectorAll<HTMLElement>(".arci-chip")];
  expect(shownPeople(list("consulted"))).toEqual(["fern", "Ana"]);
  expect(pills.map((pill) => pill.querySelector(".member-avatar") !== null)).toEqual([true, true]);
  expect(pills[0].querySelector(".member-avatar")!.textContent).toBe("F");

  pills[1].querySelector<HTMLButtonElement>(".arci-remove")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern"] }));
  await vi.waitFor(() => expect(el.textContent).toContain("Removed from Consulted."));
  expect(consultedNames()).toEqual(["fern"]);
});

it("draws the Informed list as the same pills, whose x removes that person", async () => {
  const { call, informedNames, list } = await setup(false, false, ["Cy", "DROdio"]);
  const pills = [...list("informed")!.querySelectorAll<HTMLElement>(".arci-chip.person-pill-chip")];
  expect(pills.map((pill) => pill.querySelector(".arci-person")!.textContent)).toEqual(["Cy", "DROdio"]);
  expect(pills.every((pill) => pill.querySelector(".member-avatar"))).toBe(true);
  pills[0].querySelector<HTMLButtonElement>('button[aria-label="Remove Cy from Informed"]')!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: ["DROdio"] }));
  await vi.waitFor(() => expect(informedNames()).toEqual(["DROdio"]));
});
