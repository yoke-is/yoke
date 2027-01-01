// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { addChoices, addPerson, selectedPeople, shownPeople } from "./boardPeopleTestHelpers";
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

async function setup(guest = false, fail = false, informed: ArciEntry[] = [], issue_type = "task", people: typeof members = members, host = "DROdio") {
  let lists: Record<string, { consulted?: ArciEntry[]; informed?: ArciEntry[] }> = { "demo-1": { consulted: ["fern"], informed } };
  let roomMembers = people;
  const member_names: Record<string, string[]> = {};
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...task, issue_type }];
    if (cmd === "bead_show") return { bead: { ...task, issue_type }, comments: [] };
    if (cmd === "host_name") return host;
    if (cmd === "room_view") return { online: true, members: roomMembers, member_names, held: [] };
    if (cmd === "accountable_list") return { "demo-1": "Ana" };
    if (cmd === "arci_lists") return structuredClone(lists);
    if (cmd === "arci_list_set") {
      if (fail) throw { kind: "invalid", message: "nope" };
      lists = { ...lists, [args!.bead as string]: { ...lists[args!.bead as string], [args!.list as string]: args!.names as ArciEntry[] } };
      return "DROdio";
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true), undefined, undefined, undefined, undefined, undefined, () => ["fern", "cl-106"], () => ["fern", "cl-106"]);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")).not.toBeNull());
  if (!guest) await vi.waitFor(() => expect(el.querySelector(".drawer .arci-consulted .arci-chip")).not.toBeNull());
  const list = (which: string) => el.querySelector<HTMLElement>(`.drawer .arci-${which}`);
  const consulted = () => list("consulted");
  const consultedNames = () => selectedPeople(list("consulted"));
  const informedRow = () => list("informed");
  const informedNames = () => [...list("informed")!.querySelectorAll(".arci-chip")].map((chip) => (chip as HTMLElement).dataset.label);
  const rename = async (id: string, name: string) => {
    const old = roomMembers.find((m) => m.id === id)?.name;
    if (old) (member_names[id] ??= []).push(old);
    roomMembers = roomMembers.map((m) => m.id === id ? { ...m, name } : m);
    await openBead("demo-1");
  };
  return { el, call, list, consulted, consultedNames, informedRow, informedNames, rename };
}

it("keeps the selected member on both lists after they rename", async () => {
  const { call, consulted, consultedNames, informedRow, informedNames, rename } = await setup();
  addPerson(consulted, "Ana");
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Ana"]));
  addPerson(informedRow, "Ana");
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
  const { consulted, consultedNames, informedRow, informedNames, list } = await setup();
  expect(consultedNames()).toEqual(["fern"]);
  expect(informedNames()).toEqual([]);
  expect(addChoices(consulted)).toEqual(["DROdio", "Ana", "Cy", "cl-106"]);
  expect(addChoices(informedRow)).toEqual(["DROdio", "Ana", "Cy", "fern", "cl-106"]);
  // Ana, a guest who is Accountable, is told in their own Yoke.
  expect(list("informed")!.querySelector(".arci-note")).toBeNull();
});

it("names someone on the Informed list whom the host hasn't let in, as they aren't told", async () => {
  const { list } = await setup(false, false, ["Cy", "Wren"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Wren isn't told.");
});

it("doesn't say anyone is told of an epic, as no one is", async () => {
  const { list } = await setup(false, false, ["DROdio", "Cy"], "epic");
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Yoke doesn't tell anyone when an epic is blocked or done, for now.");
});

it("says who was added as they spell their name, and saves the name the project has", async () => {
  const { call, consulted, el } = await setup(false, false, [], "task", [{ id: "d", name: "drodio", admitted: true, role: "owner" }], "Kim");
  addPerson(consulted, "DROdio");
  await vi.waitFor(() => expect(el.textContent).toContain("DROdio is Consulted now."));
  expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "d", name: "drodio" }] });
});

it("adding and removing save the whole list through Yoke, never bd, with an Undo", async () => {
  const { call, informedRow, informedNames, el, list } = await setup();
  addPerson(informedRow, "cl-106");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: ["cl-106"] }));
  await vi.waitFor(() => expect(el.textContent).toContain("cl-106 is Informed now."));
  expect(informedNames()).toEqual(["cl-106"]);
  expect(list("informed")!.querySelector(".arci-note")!.textContent).toBe("Yoke tells cl-106 in chat when it's blocked or done.");
  list("consulted")!.querySelector<HTMLButtonElement>('button[aria-label="Remove fern from Consulted"]')!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: [] }));
  await vi.waitFor(() => expect(el.textContent).toContain("Removed from Consulted."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === "Undo").at(-1)!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern"] }));
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
});

it("a refused change puts the list back and says why", async () => {
  const { consulted, consultedNames, el } = await setup(false, true);
  addPerson(consulted, "Ana");
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't change who is Consulted on task-1: nope"));
  expect(consultedNames()).toEqual(["fern"]);
});

it("a guest's board, which doesn't hold the lists, shows neither row", async () => {
  const { el, call } = await setup(true);
  expect(el.querySelector(".drawer :is(.arci-consulted, .arci-informed)")).toBeNull();
  expect(call.mock.calls.some(([cmd]) => cmd === "arci_lists")).toBe(false);
});

it("tells two people with one name apart in Consulted and Informed, and saves the one picked", async () => {
  const namesakes = [{ id: "user_2x1111", name: "Sam", admitted: true, role: "owner" }, { id: "user_2x2222", name: "Sam", admitted: true, role: "collaborator" }, { id: "user_2x3333", name: "sam", admitted: true, role: "collaborator" }];
  const { call, consulted, consultedNames, informedRow, informedNames, list } = await setup(false, false, [], "task", namesakes);
  const offered = ["Sam (Admin)", "Sam (Collaborator, …2222)", "sam (Collaborator, …3333)"];
  expect(addChoices(consulted).filter((t) => t.toLowerCase().startsWith("sam"))).toEqual(offered);
  expect(addChoices(informedRow).filter((t) => t.toLowerCase().startsWith("sam"))).toEqual(offered);

  addPerson(consulted, "Sam (Collaborator, …2222)");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "user_2x2222", name: "Sam" }] }));
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Sam (Collaborator, …2222)"]));

  addPerson(informedRow, "Sam (Admin)", "Sam");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "informed", names: [{ id: "user_2x1111", name: "Sam" }] }));
  await vi.waitFor(() => expect(informedNames()).toEqual(["Sam (Admin)"]));
  // Their pills say which Sam each is, beside the face, not only in the tooltip.
  expect(shownPeople(list("consulted"))).toEqual(["fern", "Sam (Collaborator, …2222)"]);
  expect(shownPeople(list("informed"))).toEqual(["Sam (Admin)"]);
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
  addPerson(consulted, "Ana");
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

it("offers no + once everyone who could be added is listed", async () => {
  const { list, informedNames } = await setup(false, false, ["DROdio", "Ana", "Cy", "fern", "cl-106"]);
  await vi.waitFor(() => expect(informedNames()).toHaveLength(5));
  expect(list("informed")!.querySelector(".task-people-add")).toBeNull();
  expect(list("informed")!.querySelector("input")).toBeNull();
  // Consult, with others left to add, offers it.
  expect(list("consulted")!.querySelector(".task-people-add")).not.toBeNull();
});

it("+ opens Consult's box with focus in it, and the row's label names the box only while it is there", async () => {
  const { list } = await setup();
  const label = () => list("consulted")!.querySelector(".arci-row-label")!;
  const group = () => list("consulted")!.querySelector(".arci-row-value")!;
  // fern is listed: no box, so the label names the row's people.
  expect(label().tagName).toBe("SPAN");
  expect(document.getElementById(group().getAttribute("aria-labelledby")!)).toBe(label());
  list("consulted")!.querySelector<HTMLButtonElement>(".task-people-add")!.click();
  const box = list("consulted")!.querySelector<HTMLInputElement>("input.task-person-input")!;
  expect(document.activeElement).toBe(box);
  expect(label().tagName).toBe("LABEL");
  expect(label().getAttribute("for")).toBe(box.id);
  expect(document.getElementById(group().getAttribute("aria-labelledby")!)).toBe(label());
});

it("pressing another row's + while a box is open doesn't blur that box first", async () => {
  const { list } = await setup(false, false, ["Cy"]);
  list("consulted")!.querySelector<HTMLButtonElement>(".task-people-add")!.click();
  const more = list("informed")!.querySelector<HTMLButtonElement>(".task-people-add")!;
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  more.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  more.click();
  expect(document.activeElement).toBe(list("informed")!.querySelector("input.task-person-input"));
  // One box at a time: Consult's closed.
  expect(list("consulted")!.querySelector("input")).toBeNull();
});

it("+ lists the people who can be added at once, without another click", async () => {
  const { list } = await setup();
  list("consulted")!.querySelector<HTMLButtonElement>(".task-people-add")!.click();
  const box = list("consulted")!.querySelector<HTMLInputElement>("input.task-person-input")!;
  expect(box.getAttribute("aria-expanded")).toBe("true");
  const shown = [...list("consulted")!.querySelectorAll<HTMLElement>('[role="option"] .task-people-name')].map((n) => n.textContent);
  expect(shown).toEqual(["DROdio", "Ana", "Cy", "cl-106"]);
});

it("after a pick the box stays open, so several people are added by typing one after another", async () => {
  const { list, call, consultedNames } = await setup();
  list("consulted")!.querySelector<HTMLButtonElement>(".task-people-add")!.click();
  const type = async (text: string) => {
    const box = list("consulted")!.querySelector<HTMLInputElement>("input.task-person-input")!;
    expect(document.activeElement).toBe(box);
    box.value = text;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  await type("ana");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "a", name: "Ana" }] }));
  await vi.waitFor(() => expect(list("consulted")!.querySelector<HTMLInputElement>("input.task-person-input")!.readOnly).toBe(false));
  await type("cl-1");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("arci_list_set", { id: "p", bead: "demo-1", list: "consulted", names: ["fern", { id: "a", name: "Ana" }, "cl-106"] }));
  await vi.waitFor(() => expect(consultedNames()).toEqual(["fern", "Ana", "cl-106"]));
  // Leaving the empty box closes it onto the + again.
  list("consulted")!.querySelector<HTMLInputElement>("input.task-person-input")!.blur();
  await vi.waitFor(() => expect(list("consulted")!.querySelector("input")).toBeNull());
  expect(list("consulted")!.querySelector(".task-people-add")).not.toBeNull();
});

it("picking the last person left closes the box, with no + as nobody is left to add", async () => {
  const { list, informedNames } = await setup(false, false, ["DROdio", "Ana", "Cy", "fern"]);
  await vi.waitFor(() => expect(informedNames()).toHaveLength(4));
  list("informed")!.querySelector<HTMLButtonElement>(".task-people-add")!.click();
  const option = [...list("informed")!.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(option.map((o) => o.querySelector(".task-people-name")!.textContent)).toEqual(["cl-106"]);
  option[0].click();
  await vi.waitFor(() => expect(informedNames()).toEqual(["DROdio", "Ana", "Cy", "fern", "cl-106"]));
  expect(list("informed")!.querySelector("input")).toBeNull();
  expect(list("informed")!.querySelector(".task-people-add")).toBeNull();
});

it("names a Team lead's role in full in Consulted and Informed too", async () => {
  const people = [{ id: "user_2x1111", name: "Sam", admitted: true, role: "lead" }, { id: "user_2x2222", name: "Sam", admitted: true, role: "viewer" }];
  const { consulted, informedRow } = await setup(false, false, [], "task", people);
  for (const row of [consulted, informedRow]) {
    expect(addChoices(row).filter((t) => t.startsWith("Sam"))).toEqual(["Sam (Team lead)", "Sam (Viewer)"]);
  }
});
