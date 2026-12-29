// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

vi.mock("./components/dialogs", () => ({ openDialog: vi.fn() }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "First title", status: "open", issue_type: "task", assignee: null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

async function openCard() {
  let bead = { ...task };
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [{ ...bead }];
    if (cmd === "bead_show") return { bead: { ...bead }, comments: [] };
    return null;
  });
  const el = boardView(project as never, call as never, false, vi.fn(async () => true));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .arci")).not.toBeNull());
  const shows = () => call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  return { el, shows, retitle: (title: string) => { bead = { ...bead, title } } };
}

const title = (el: HTMLElement) => el.querySelector<HTMLInputElement>(".drawer input.task-title")?.value;
const press = (on: Element, type: string) => on.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));

it("a press on a card's control that spans the card's redraw still reaches that control", async () => {
  const { el, shows, retitle } = await openCard();
  const control = el.querySelector<HTMLButtonElement>(".drawer button.close")!;
  const clicks = vi.fn();
  control.addEventListener("click", clicks);

  press(control, "pointerdown");
  // The card's read lands while the button is held, with a change to draw.
  retitle("Second title");
  const before = shows();
  await openBead("demo-1");
  await vi.waitFor(() => expect(shows()).toBeGreaterThan(before));
  await new Promise((r) => setTimeout(r, 20));
  expect(control.isConnected).toBe(true);

  press(control, "pointerup");
  press(control, "click");
  expect(clicks).toHaveBeenCalledTimes(1);
});

it("the redraw held back during a press is drawn once the press ends", async () => {
  const { el, retitle } = await openCard();
  const control = el.querySelector<HTMLButtonElement>(".drawer button.close")!;
  press(control, "pointerdown");
  retitle("Second title");
  await openBead("demo-1");
  await new Promise((r) => setTimeout(r, 20));
  expect(title(el)).toBe("First title");
  press(control, "pointerup");
  await vi.waitFor(() => expect(title(el)).toBe("Second title"));
});
