// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBead, stopBoard } from "./board";
import { hostBoard as setup, hostTask as task, hostCard as card, hostDrawer as drawer } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("the host's card panel and moves", () => {
  const ptr = (type: string, x: number, y = 0) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
  const drag = (el: HTMLElement, column: string) => {
    card(el).dispatchEvent(ptr("pointerdown", 0));
    const lane = el.querySelector<HTMLElement>(`[data-column="${column}"]`)!;
    lane.dispatchEvent(ptr("pointermove", 40, 10));
    lane.dispatchEvent(ptr("pointerup", 40, 10));
  };

  afterEach(() => document.body.replaceChildren());

  it.each([
    ["backlog", "in_progress", "in_progress", /to In progress on the board\. Start it/],
    ["in_progress", "backlog", "open", /to Backlog on the board\. Tell whichever agent holds it to stop/],
    ["open", "done", "closed", /to Done on the board\. It's closed\. Tell whichever agent holds it to stop/],
  ])("a card dragged from %s to %s sets the status, comments and tells the Concierge", async (from, to, status, ticket) => {
    const { el, writes, tell } = setup(from === "backlog" ? "open" : from, { assignee: "eng1" });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, to);
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([{ kind: "status", status }, { kind: "comment", text: `Moved to ${{ backlog: "Backlog", in_progress: "In progress", done: "Done" }[to]} by DROdio` }]);
    expect(tell.mock.calls[0][0]).toMatch(ticket);
    await vi.waitFor(() => expect(el.querySelector(`[data-column="${to}"] [data-bead="yoke-5si.6"]`)).not.toBeNull());
  });

  it("asks for an optional reason before moving a card to Blocked", async () => {
    const { el, writes, tell } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, "blocked");
    const form = el.querySelector<HTMLFormElement>("form.board-prompt")!;
    expect(writes).toEqual([]);
    form.querySelector("input")!.value = "Waiting on the relay";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([{ kind: "status", status: "blocked" }, { kind: "comment", text: "Moved to Blocked by DROdio: Waiting on the relay" }]);
    expect(tell.mock.calls[0][0]).toMatch(/to Blocked .*stop\. Reason: Waiting on the relay/);
  });

  it.each([
    ["an open blocker", "in_progress", "In progress", { dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }, /Waiting on yoke-1/],
    ["an open blocker", "backlog", "Backlog", { dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }, /Waiting on yoke-1/],
    ["a stalled label", "in_progress", "In progress", { labels: ["stalled"] }, /Stalled/],
  ])("refuses to move a card held in Blocked by %s to %s, and says why", async (_why, to, title, over, reason) => {
    const blocker = { ...task, id: "yoke-1", title: "Relay", status: "in_progress" };
    const { el, writes, tell } = setup("open", over, [blocker]);
    await vi.waitFor(() => expect(el.querySelector('[data-column="blocked"] [data-bead="yoke-5si.6"]')).not.toBeNull());
    drag(el, to);
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toMatch(reason));
    expect(el.querySelector(".board-toast")!.textContent).toContain(`Can't move task-5si.6 to ${title}`);
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
  });

  it("undoes a move to Done in one click, reopening the bead", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, "done");
    await vi.waitFor(() => expect(el.querySelector(".board-toast button")).not.toBeNull());
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "status", status: "open" }));
    await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] [data-bead="yoke-5si.6"]')).not.toBeNull());
  });

  it("opens the card on a click, not after a drag, and leaves a press with ⌥ to drag-to-ask", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    expect(card(el).hasAttribute("data-drag")).toBe(true);
    card(el).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, altKey: true }));
    window.dispatchEvent(ptr("pointermove", 80));
    window.dispatchEvent(ptr("pointerup", 80));
    expect(document.querySelector(".card-ghost")).toBeNull();
    drag(el, "done");
    card(el).click();
    expect(drawer(el)).toBeNull();
    await vi.waitFor(() => expect(writes.length).toBe(2));
    card(el).click();
    expect(drawer(el)).not.toBeNull();
    expect(writes.length).toBe(2);
  });


  it("names the status by its column alone, bd's word for it only in the tooltip", async () => {
    const { el } = setup("open");
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector("dl")).not.toBeNull());
    const status = [...drawer(el)!.querySelectorAll("dt")].find((dt) => dt.textContent === "Status")!.nextElementSibling as HTMLElement;
    expect(status.textContent).toBe("Backlog");
    expect(status.title).toBe("bd status: open");
  });
});
