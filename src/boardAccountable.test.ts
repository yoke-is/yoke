// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [], created_by: "fern" };
const members = [
  { id: "a", name: "Ana", admitted: true, role: "owner" },
  { id: "c", name: "Cy", admitted: true, role: "viewer" },
];
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function setup(fail = false, guest = false, list?: () => Promise<Record<string, string>>, save?: () => Promise<void>, assignee: string | null = null) {
  let chosen: Record<string, string> = {};
  const bead = { ...task, assignee };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [{ ...bead }];
    if (cmd === "bead_show") return { bead: { ...bead }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, hold: false, members, held: [] };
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
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true), undefined, undefined, undefined, undefined, undefined, () => ["fern", "cl-106"]);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLSelectElement>(".drawer select.accountable-pick");
  const resp = () => el.querySelector<HTMLSelectElement>(".drawer select.assignee-pick");
  if (!guest) await vi.waitFor(() => expect(acc()?.options.length).toBe(3));
  return { el, call, acc, resp };
}
const texts = (s: HTMLSelectElement | null) => [...(s?.options ?? [])].map((o) => o.textContent);

it("Accountable offers only people, defaulting to the host for an agent-made task", async () => {
  const { acc } = await setup();
  expect(texts(acc())).toEqual(["DROdio (project owner)", "DROdio", "Ana"]);
  expect(acc()!.value).toBe("");
});

it("shows the default project owner by role when Responsible already names them", async () => {
  const { acc, resp } = await setup(false, false, undefined, undefined, "drodio");
  expect(acc()!.selectedOptions[0].textContent).toBe("Project owner");
  expect(resp()!.value).toBe("DROdio");
  expect(acc()!.options[1].value).toBe("DROdio");
});

it("Responsible offers people, then the project's agents", async () => {
  const { resp } = await setup();
  expect([...resp()!.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["People", "Agents"]);
  expect(texts(resp())).toEqual(["Nobody", "DROdio", "Ana", "Cy", "fern", "cl-106"]);
  expect(resp()!.closest("label")!.textContent).toContain("Responsible");
});

it("uses a pill shape on the native Responsible picker when an agent is selected", async () => {
  const { resp } = await setup(false, false, undefined, undefined, "fern");
  expect(resp()!.value).toBe("fern");
  expect(resp()!.matches("select.task-agent-pick")).toBe(true);
  expect(resp()!.matches(".task-agent")).toBe(false);
});

it("picking someone saves them as Accountable through Yoke, never bd, with an Undo", async () => {
  const { acc, call, el } = await setup();
  acc()!.value = "Ana";
  acc()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "Ana", expect: "" }));
  await vi.waitFor(() => expect(el.textContent).toContain("Ana is Accountable now."));
  expect(acc()!.value).toBe("Ana");
  expect(call.mock.calls.some(([cmd]) => cmd === "bead_write")).toBe(false);
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("accountable_set", { id: "p", bead: "demo-1", name: "", expect: "Ana" }));
});

it("a refused change puts the one before back and says why", async () => {
  const { acc, el } = await setup(true);
  acc()!.value = "Ana";
  acc()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't change who is Accountable for task-1: nope"));
  expect(acc()!.value).toBe("");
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
  acc()!.value = "Ana";
  acc()!.dispatchEvent(new Event("change"));
  // A read that starts while the save is in flight.
  void openBead("demo-1");
  await vi.waitFor(() => expect(reads.length).toBe(2));
  reads[0]({});
  reads[1]({});
  finishSave();
  await vi.waitFor(() => expect(acc()!.disabled).toBe(false));
  await new Promise((r) => setTimeout(r, 20));
  expect(acc()!.value).toBe("Ana");
  // Once the save settles, a fresh read is taken again.
  void openBead("demo-1");
  await vi.waitFor(() => expect(reads.length).toBe(3));
  reads[2]({ "demo-1": "DROdio" });
  await vi.waitFor(() => expect(acc()!.value).toBe("DROdio"));
});

it("a task an agent filed from someone's chat message defaults to that person", async () => {
  const filed = { ...task, description: "From msg-01ANA: make the button blue." };
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [{ ...filed }];
    if (cmd === "bead_show") return { bead: { ...filed }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, hold: false, members, held: [] };
    if (cmd === "accountable_list") return {};
    return null;
  });
  const links = { mentions: () => [], show: () => {}, messageAuthor: (id: string) => (id === "01ANA" ? { name: "Ana", host: false } : null) };
  const el = boardView(project as never, call as never, false, vi.fn(async () => true), undefined, links);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  const acc = () => el.querySelector<HTMLSelectElement>(".drawer select.accountable-pick");
  await vi.waitFor(() => expect(acc()?.options.length).toBe(3));
  expect(texts(acc())).toEqual(["Ana (asked in chat)", "DROdio", "Ana"]);
});
