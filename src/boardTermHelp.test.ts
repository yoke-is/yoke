// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { resetNeedsDisclosures } from "./components/needsDisclosure";
import { resetTermHelp } from "./components/termHelp";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true }, call: vi.fn(async () => null), render: vi.fn() }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null, labels: [] as string[], dependencies: [], created_by: "fern" };
const members = [{ id: "a", name: "Ana", admitted: true, role: "owner" }];
afterEach(() => { stopBoard(); resetTermHelp(); resetNeedsDisclosures(); document.body.replaceChildren(); });

async function setup(labels: string[] = [], id = "demo-1") {
  let bead = { ...task, id, labels };
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [bead];
    if (cmd === "bead_show") return { bead, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return { online: true, members, member_names: {}, held: [] };
    if (cmd === "accountable_list") return { [id]: "Ana" };
    if (cmd === "arci_lists") return { [id]: { consulted: ["fern"], informed: [] } };
    return null;
  });
  const tell = vi.fn(async () => true);
  const el = boardView(project as never, call as never, false, tell, undefined, undefined, undefined, undefined, undefined, () => ["fern"], () => ["fern"]);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-consulted .arci-chip")).not.toBeNull());
  const help = (label: string) => el.querySelector<HTMLButtonElement>(`.drawer button.term-help[aria-label="${label}"]`)!;
  const text = (b: HTMLButtonElement) => document.getElementById(b.getAttribute("aria-controls")!)!;
  const retitle = (title: string) => { bead = { ...bead, title }; };
  return { el, call, tell, help, text, retitle };
}

it.each([
  ["A", "What is Accountable?", "Accountable: the one person who answers for the result. Yoke tells them when the task is blocked or done."],
  ["R", "What is Responsible?", "Responsible: the agent or person doing the work. A task can't start until someone is Responsible for it."],
  ["C", "What is Consulted?", "Consulted: people whose input the work should get. It's a note for whoever does the work; Yoke doesn't message them."],
  ["I", "What is Informed?", "Informed: people kept up to date. Yoke tells them when the task is blocked or done."],
])("the %s row's ? explains its role in place, under the row, and hides it again", async (letter, label, words) => {
  const { el, tell, help, text } = await setup();
  const b = help(label);
  expect(b.closest(".arci-row")!.classList).toContain(`arci-row-${letter.toLowerCase()}`);
  expect(b.getAttribute("aria-expanded")).toBe("false");
  expect(text(b).hidden).toBe(true);
  b.click();
  expect(b.getAttribute("aria-expanded")).toBe("true");
  expect(text(b).hidden).toBe(false);
  expect(text(b).textContent).toBe(words);
  // In place: the explanation is in the same row, and nothing goes to the chat.
  expect(text(b).parentElement).toBe(b.closest(".arci-row"));
  expect(tell).not.toHaveBeenCalled();
  help(label).click();
  expect(text(help(label)).hidden).toBe(true);
  expect(el.querySelectorAll(".drawer .term-help-text:not([hidden])")).toHaveLength(0);
});

it("the RACI section's ? sits at its top, beside its heading, and explains the four roles", async () => {
  const { el, help, text } = await setup();
  const b = help("What is RACI?");
  const head = el.querySelector(".drawer .arci-rows > .arci-head")!;
  expect(head).toBe(el.querySelector(".drawer .arci-rows")!.firstElementChild);
  expect(b.parentElement).toBe(head);
  expect(head.querySelector("h3")?.textContent).toBe("RACI");
  b.click();
  expect(text(b).textContent).toBe("RACI says who does what on this task: Responsible does the work, Accountable answers for the result, Consulted give input, and Informed are kept up to date. Press the ? on a row for more.");
});

it("an opened explanation stays open when the board redraws", async () => {
  const { el, help, text, retitle } = await setup();
  help("What is Informed?").click();
  const drawn = el.querySelector(".drawer .arci-rows");
  // A changed task redraws the board, the drawer with it, at the next poll (every 4 s).
  retitle("A renamed task");
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-rows")).not.toBe(drawn), { timeout: 6000 });
  expect(help("What is Informed?").getAttribute("aria-expanded")).toBe("true");
  expect(text(help("What is Informed?")).hidden).toBe(false);
}, 15_000);

it("an explanation opened on one task stays closed on another", async () => {
  const { help } = await setup();
  help("What is Informed?").click();
  stopBoard();
  document.body.replaceChildren();
  const other = await setup([], "demo-2");
  expect(other.help("What is Informed?").getAttribute("aria-expanded")).toBe("false");
});

it("Needs you has a ? at its top, beside the heading, that explains the section and leaves it open or closed as it was", async () => {
  const { el, tell, help, text } = await setup(["needs-you"]);
  const section = el.querySelector<HTMLElement>(".drawer section.needs-you")!;
  const b = help("What is Needs you?");
  expect(b.parentElement).toBe(section);
  // Not in the heading, whose words are the section's toggle.
  expect(b.closest("h3")).toBeNull();
  expect(section.querySelector("h3")?.textContent).toBe("Needs you");
  const collapsed = section.classList.contains("collapsed");
  b.click();
  expect(text(b).hidden).toBe(false);
  expect(text(b).textContent).toBe("This task waits on something only you can do. Below are what blocks it, the fix the agent proposes and what you can do. It stays in Blocked until then.");
  expect(el.querySelector(".drawer section.needs-you")!.classList.contains("collapsed")).toBe(collapsed);
  expect(tell).not.toHaveBeenCalled();
});
