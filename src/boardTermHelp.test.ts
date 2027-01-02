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
    if (cmd === "host_name") return "Marlow";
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

it("ARCI's rows have no ? buttons: each letter's tooltip explains its role", async () => {
  const { el } = await setup();
  expect(el.querySelector(".drawer .arci-rows > h3")?.textContent).toBe("ARCI");
  expect(el.querySelectorAll(".drawer .arci-rows .term-help, .drawer .arci-rows .term-help-text")).toHaveLength(0);
  expect([...el.querySelectorAll<HTMLElement>(".drawer .arci-row > .arci")].map((n) => [n.textContent, n.title.split(":")[0]]))
    .toEqual([["A", "Accountable"], ["R", "Responsible"], ["C", "Consulted"], ["I", "Informed"]]);
  // The words are off the screen, and still name each row to a screen reader.
  const named = [...el.querySelectorAll<HTMLElement>(".drawer .arci-row-value")].map((v) => document.getElementById(v.getAttribute("aria-labelledby")!)!);
  expect(named.map((n) => n.textContent)).toEqual(["Accountable", "Responsible", "Consult", "Inform"]);
  expect(named.every((n) => n.classList.contains("visually-hidden"))).toBe(true);
});

it("an opened explanation stays open when the board redraws", async () => {
  const { el, help, text, retitle } = await setup(["needs-you"]);
  help("What is Needs you?").click();
  const drawn = el.querySelector(".drawer .arci-rows");
  // A changed task redraws the board, the drawer with it, at the next poll (every 4 s).
  retitle("A renamed task");
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci-rows")).not.toBe(drawn), { timeout: 6000 });
  expect(help("What is Needs you?").getAttribute("aria-expanded")).toBe("true");
  expect(text(help("What is Needs you?")).hidden).toBe(false);
}, 15_000);

it("an explanation opened on one task stays closed on another", async () => {
  const { help } = await setup(["needs-you"]);
  help("What is Needs you?").click();
  stopBoard();
  document.body.replaceChildren();
  const other = await setup(["needs-you"], "demo-2");
  expect(other.help("What is Needs you?").getAttribute("aria-expanded")).toBe("false");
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
