// @vitest-environment happy-dom
// A guest's board shows who is Accountable as the host sent it with the tasks; an Owner or
// Collaborator changes it through the host's app, a Viewer only sees it.
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { optionTexts, peopleBox, removePerson, selectPerson, selectedPeople, selectedPerson } from "./boardPeopleTestHelpers";

const app = vi.hoisted(() => ({ state: { relayUp: true, joined: [{ room: "room", access: "collaborator" }] } }));
vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => app);

const room = { id: "room", name: "Project", folder: "", kitchen: { host: "local", name: "project" } };
const task: Record<string, unknown> = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
/** Other tasks the host shares, such as the task's epic. */
let others: Record<string, unknown>[] = [];
afterEach(() => { stopBoard(); document.body.replaceChildren(); vi.useRealTimers(); others = []; delete task.parent; delete task.description; task.created_by = "fern"; });

async function setup(access: string, sent: () => unknown) {
  app.state.joined = [{ room: "room", access }];
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [{ ...task }, ...others];
    if (cmd === "room_accountable") return sent();
    if (cmd === "accountable_set") return "";
    if (cmd === "host_name") return "Sam";
    return null;
  });
  const el = boardView(room as never, call as never, true);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLElement>(".drawer .arci-row-a");
  return { el, call, acc };
}
const fromHost = (chosen: Record<string, string>) => ({ host: "DROdio", people: ["DROdio", "Ana", "Sam"], chosen });

it("a Collaborator sees the host's choice and changes it through the host's app", async () => {
  const { acc, call, el } = await setup("collaborator", () => fromHost({ "demo-1": "Ana" }));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Ana"));
  removePerson(acc());
  // The host's people, not this guest's own name as host, and the default to go back to.
  expect(optionTexts(acc())).toEqual(["DROdio (project owner)", "DROdio", "Ana", "Sam"]);
  selectPerson(acc(), "Sam");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "room", bead: "demo-1", name: "Sam", expect: "Ana" }));
  await vi.waitFor(() => expect(el.textContent).toContain("Sam is Accountable now."));
  expect(call.mock.calls.some(([cmd]) => cmd === "accountable_history")).toBe(false);
  expect(call.mock.calls.some(([cmd]) => cmd === "accountable_list")).toBe(false);
});

it("a Viewer sees who is Accountable but can't change it", async () => {
  const { acc, el } = await setup("viewer", () => fromHost({ "demo-1": "Ana" }));
  const row = () => el.querySelector(".drawer .accountable-label");
  await vi.waitFor(() => expect(selectedPeople(row())).toEqual(["Ana"]));
  expect(peopleBox(acc())).toBeNull();
  expect(row()!.querySelector(".arci-remove")).toBeNull();
  expect(row()!.querySelector(".task-people-picker")?.getAttribute("title")).toContain("Only Owners and Collaborators");
});

it("a change the host sends with its next tasks shows on the open task", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let chosen: Record<string, string> = {};
  const { acc } = await setup("owner", () => fromHost(chosen));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("DROdio (project owner)"));
  chosen = { "demo-1": "Ana" };
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Ana"));
});

it("before the host has sent it, a guest's board shows no Accountable row rather than a guess", async () => {
  const { el } = await setup("owner", () => null);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")).not.toBeNull());
  expect(el.querySelector(".drawer .accountable-label")).toBeNull();
});

it("a default that would come from the chat message a task was filed from is left to the host's Mac", async () => {
  task.description = "Filed from msg-01ABC.";
  const { acc } = await setup("collaborator", () => fromHost({}));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Default (the project owner's Mac works it out)"));
});

it("so is one that an epic filed from a chat message could decide, over the task's own creator", async () => {
  others = [{ id: "epic-1", title: "An epic", status: "open", issue_type: "epic", assignee: null, labels: [], dependencies: [], description: "From msg-01ABC." }];
  task.parent = "epic-1";
  task.created_by = "Sam";
  const { acc } = await setup("collaborator", () => fromHost({}));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Default (the project owner's Mac works it out)"));
});

it("a host's pick shows as it is, and a task citing no message keeps the default's name", async () => {
  task.description = "Filed from msg-01ABC.";
  const picked = await setup("collaborator", () => fromHost({ "demo-1": "Ana" }));
  await vi.waitFor(() => expect(selectedPerson(picked.acc())).toBe("Ana"));
  stopBoard();
  document.body.replaceChildren();
  delete task.description;
  const plain = await setup("collaborator", () => fromHost({}));
  await vi.waitFor(() => expect(selectedPerson(plain.acc())).toBe("DROdio (project owner)"));
});

it("a default the host worked out from a cited message shows as the host's board shows it", async () => {
  task.description = "Filed from msg-01ABC.";
  const { acc } = await setup("collaborator", () => ({ ...fromHost({}), defaults: { "demo-1": { name: "Ana", from: "message" } } }));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Ana (asked in chat)"));
});

it("so does one from an epic filed from a chat message, and the host as owner of a task they're assigned", async () => {
  others = [{ id: "epic-1", title: "An epic", status: "open", issue_type: "epic", assignee: null, labels: [], dependencies: [], description: "From msg-01ABC." }];
  task.parent = "epic-1";
  const epic = await setup("collaborator", () => ({ ...fromHost({}), defaults: { "demo-1": { name: "Ana", from: "epic" } } }));
  await vi.waitFor(() => expect(selectedPerson(epic.acc())).toBe("Ana (from the epic)"));
  stopBoard();
  document.body.replaceChildren();
  task.assignee = "DROdio";
  try {
    const owner = await setup("collaborator", () => ({ ...fromHost({}), defaults: { "demo-1": { name: "DROdio", from: "host" } } }));
    await vi.waitFor(() => expect(selectedPerson(owner.acc())).toBe("Project owner"));
  } finally {
    task.assignee = null;
  }
});

it("a default sent in a shape this board doesn't know is left to the host's Mac", async () => {
  task.description = "Filed from msg-01ABC.";
  const { acc } = await setup("collaborator", () => ({ ...fromHost({}), defaults: { "demo-1": { name: "Ana", from: "somewhere" } } }));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Default (the project owner's Mac works it out)"));
});

it("a task with no other default shows the project's Accountable person the host sent", async () => {
  const { acc } = await setup("collaborator", () => ({ ...fromHost({}), project: { name: "Ana", chosen: true } }));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("Ana (Accountable for the project)"));
});

it("the host as the project's default, not picked, still shows as the project owner", async () => {
  const { acc } = await setup("collaborator", () => ({ ...fromHost({}), project: { name: "DROdio", chosen: false } }));
  await vi.waitFor(() => expect(selectedPerson(acc())).toBe("DROdio (project owner)"));
});
