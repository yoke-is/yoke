// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, closeBoardTask, openBead, stopBoard } from "./board";
import { ownRing } from "./ownRing";
import { choicesBehindX, optionTexts, peopleBox, peoplePicker, removePerson, selectPerson, selectedPerson, shownPeople } from "./boardPeopleTestHelpers";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const members = [
  { id: "a", name: "Ana", admitted: true, role: "owner" },
  { id: "c", name: "Cy", admitted: true, role: "viewer" },
];
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(fail = false, guest = false, list?: () => Promise<Record<string, string>>, save?: () => Promise<void>, assignee: string | null = null, workers?: Parameters<typeof boardView>[6], host = "DROdio") {
  let chosen: Record<string, string> = {};
  const bead = { ...task, assignee };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...bead }];
    if (cmd === "bead_show") return { bead: { ...bead }, comments: [] };
    if (cmd === "host_name") return host;
    if (cmd === "room_view") return { online: true, members, held: [] };
    if (cmd === "accountable_list") return list ? list() : { ...chosen };
    if (cmd === "accountable_set") {
      if (fail) throw { kind: "invalid", message: "nope" };
      if (save) await save();
      const name = args!.name as string;
      chosen = name ? { ...chosen, [args!.bead as string]: name } : {};
      return "DROdio";
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true), undefined, undefined, workers, undefined, undefined, () => ["fern", "cl-106"]);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLElement>(".drawer .arci-row-a");
  const resp = () => el.querySelector<HTMLElement>(".drawer .arci-row-r");
  if (!guest) await vi.waitFor(() => expect(choicesBehindX(acc)).toEqual(["DROdio", "Ana"]));
  return { el, call, acc, resp };
}

it("Accountable offers only people, defaulting to the host for an agent-made task", async () => {
  const { acc } = await setup();
  expect(selectedPerson(acc())).toBe("DROdio (project owner)");
  expect(peoplePicker(acc())!.querySelector(".arci-chip")!.classList.contains("arci-default")).toBe(true);
  // No box until the person shown is removed, which opens it and changes nothing yet.
  expect(peopleBox(acc())).toBeNull();
  removePerson(acc());
  expect(selectedPerson(acc())).toBeUndefined();
  expect(optionTexts(acc())).toEqual(["DROdio", "Ana"]);
});

it("shows the host in the colour the rest of the window does, signed out too", async () => {
  const { acc } = await setup();
  await vi.waitFor(() => expect(acc()!.querySelector<HTMLElement>(".ringed")?.style.getPropertyValue("--ring")).toBe(ownRing()));
});

it("shows the default project owner by role when Responsible already names them", async () => {
  const { acc, resp } = await setup(false, false, undefined, undefined, "drodio");
  expect(selectedPerson(acc())).toBe("Project owner");
  expect(selectedPerson(resp())).toBe("DROdio");
  expect(choicesBehindX(acc)).toContain("DROdio");
});

it("Responsible offers people, then the project's agents", async () => {
  const { resp } = await setup();
  expect(optionTexts(resp())).toEqual(["DROdio", "Ana", "Cy", "fern", "cl-106"]);
  expect([...peoplePicker(resp())!.querySelectorAll(".task-people-group")].map((group) => group.textContent)).toEqual(["People", "Agents"]);
  expect(peopleBox(resp())!.getAttribute("aria-label")).toBe("Responsible");
  expect(selectedPerson(resp())).toBeUndefined();
});

it("shows a Responsible agent tag with its worker tooltip", async () => {
  const workers = () => new Map([["demo-1", [{ agent: "fern", owner: { name: "DROdio", this_mac: false } }]]]);
  const { resp } = await setup(false, false, undefined, undefined, "fern", workers);
  expect(selectedPerson(resp())).toBe("fern");
  const picker = peoplePicker(resp())!;
  expect(picker.matches(".task-agent-pick")).toBe(true);
  const chip = picker.querySelector(".arci-chip");
  expect(chip?.textContent).toContain("fern");
  expect(chip?.getAttribute("title")).toBe("fern · DROdio's agent");
});

it("says who is Accountable as they spell their name, and saves the name the project has", async () => {
  const { acc, call, el } = await setup(false, false, undefined, undefined, null, undefined, "drodio");
  removePerson(acc());
  selectPerson(acc(), "DROdio");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", expect.objectContaining({ name: "drodio" })));
  await vi.waitFor(() => expect(el.textContent).toContain("DROdio is Accountable now."));
});

it("picking someone saves them as Accountable through Yoke, never bd, with an Undo", async () => {
  const { acc, call, el } = await setup();
  removePerson(acc());
  selectPerson(acc(), "Ana");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "Ana", member: "a", expect: "" }));
  await vi.waitFor(() => expect(el.textContent).toContain("Ana is Accountable now."));
  expect(selectedPerson(acc())).toBe("Ana");
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "", expect: "Ana", expect_member: "a" }));
});

it("a refused change puts the one before back and says why", async () => {
  const { acc, el } = await setup(true);
  removePerson(acc());
  selectPerson(acc(), "Ana");
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't change who is Accountable for task-1: nope"));
  expect(selectedPerson(acc())).toBe("DROdio (project owner)");
});

it("a guest's board, which doesn't hold the host's choice, shows no Accountable row", async () => {
  const { el, call } = await setup(false, true);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")).not.toBeNull());
  expect(el.querySelector(".drawer .accountable-label")).toBeNull();
  expect(call.mock.calls.some(([cmd]) => cmd === "accountable_list")).toBe(false);
});

it("a list read that overlaps a pick, before or during its save, can't put the old choice back", async () => {
  const reads: ((v: Record<string, string>) => void)[] = [];
  let first = true;
  const list = () => (first ? ((first = false), Promise.resolve({})) : new Promise<Record<string, string>>((r) => reads.push(r)));
  let finishSave = () => {};
  const save = () => new Promise<void>((r) => (finishSave = r));
  const { acc } = await setup(false, false, list, save);
  // A read that starts before the pick and ends while it is saving.
  void openBead("demo-1");
  await vi.waitFor(() => expect(reads.length).toBe(1));
  removePerson(acc());
  selectPerson(acc(), "Ana");
  // A read that starts while the save is in flight.
  void openBead("demo-1");
  await vi.waitFor(() => expect(reads.length).toBe(2));
  reads[0]({});
  reads[1]({});
  finishSave();
  await vi.waitFor(() => expect(peoplePicker(acc())!.querySelector<HTMLButtonElement>(".arci-remove")!.disabled).toBe(false));
  await new Promise((r) => setTimeout(r, 20));
  expect(selectedPerson(acc())).toBe("Ana");
  // Once the save settles, a fresh read is taken again.
  void openBead("demo-1");
  await vi.waitFor(() => expect(reads.length).toBe(3));
  reads[2]({ "demo-1": "DROdio" });
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("DROdio"));
});

it("a task an agent filed from someone's chat message defaults to that person", async () => {
  const filed = { ...task, description: "From msg-01ANA: make the button blue." };
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [{ ...filed }];
    if (cmd === "bead_show") return { bead: { ...filed }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, members, held: [] };
    if (cmd === "accountable_list") return {};
    return null;
  });
  const links = { mentions: () => [], show: () => {}, messageAuthor: (id: string) => (id === "01ANA" ? { name: "Ana", host: false } : null) };
  const el = boardView(project as never, call as never, false, vi.fn(async () => true), undefined, links);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLElement>(".drawer .arci-row-a");
  await vi.waitFor(() => expect(choicesBehindX(acc)).toEqual(["DROdio", "Ana"]));
  expect(selectedPerson(acc())).toBe("Ana (asked in chat)");
  // The pill shows the person, not where the default came from: that is its tooltip.
  expect(shownPeople(peoplePicker(acc()))).toEqual(["Ana"]);
  const pill = peoplePicker(acc())!.querySelector(".arci-chip")!;
  expect(pill.getAttribute("title")).toBe("Ana (asked in chat)");
  expect(pill.querySelector(".member-avatar")?.textContent).toBe("A");
});

it.each([
  [{ created_by: "Ana" }, "created it"],
  [{ description: "From msg-01ANA." }, "asked in chat"],
])("keeps the default Accountable person after a member rename", async (source, why) => {
  const bead = { ...task, ...source };
  const renamed = [{ ...members[0], name: "Anika" }, members[1]];
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [bead];
    if (cmd === "bead_show") return { bead, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { members: renamed, member_names: { a: ["Ana"] } };
    if (cmd === "accountable_list") return {};
    return null;
  });
  const links = {
    mentions: () => [], show: () => {},
    messageAuthor: () => ({ id: "a", name: "Ana", host: false }),
  };
  const el = boardView(project as never, call as never, false, vi.fn(async () => true), undefined, links);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLElement>(".drawer .arci-row-a");
  await vi.waitFor(() => expect(choicesBehindX(acc)).toEqual(["DROdio", "Anika"]));
  expect(selectedPerson(acc())).toBe(`Anika (${why})`);
});

it("closes Accountable's opened box when focus leaves it empty, and when the task's panel closes", async () => {
  const { acc } = await setup();
  removePerson(acc());
  expect(peopleBox(acc())).not.toBeNull();
  // Focus leaves the empty box: the person shown before comes back, and nothing was saved.
  peopleBox(acc())!.focus();
  peopleBox(acc())!.blur();
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("DROdio (project owner)"));
  expect(peopleBox(acc())).toBeNull();
  // Opened again, then the panel closes and the task opens anew: it names someone again.
  removePerson(acc());
  expect(selectedPerson(acc())).toBeUndefined();
  closeBoardTask();
  await vi.waitFor(() => expect(acc()).toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("DROdio (project owner)"));
  expect(peopleBox(acc())).toBeNull();
});
