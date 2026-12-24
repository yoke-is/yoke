// @vitest-environment happy-dom
// A moved project's server can make a change and answer with something Yoke can't read.
import { afterEach, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { APPROVED, type Bead } from "./boardLogic";
import { optionTexts, peopleBox, selectPerson, selectedPerson } from "./boardPeopleTestHelpers";
import { beads, hostProject } from "./boardTestFixtures";

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

const unread = { kind: "unconfirmed", message: "not confirmed: Yoke couldn't read the project server's answer." };
const task = (over: Partial<Bead> = {}): Bead => ({ ...beads[0], id: "yoke-1", title: "Water", priority: 2, ...over });

/** A board whose writes are made when `makes`, and never answered in a way Yoke can read. While
 *  `hold.lists` is set, each read of the list or a task waits until it is released. */
const board = async (all: Bead[], makes = true, comments: { author: string; text: string; created_at: string }[] = []) => {
  const store = all.map((b) => ({ ...b }));
  const hold: { lists: (() => void)[] | null } = { lists: null };
  const wrote: string[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const b = store.find((x) => x.id === args?.bead);
    if (hold.lists && (cmd === "beads_list" || cmd === "bead_show")) await new Promise<void>((r) => hold.lists!.push(r));
    if (cmd === "beads_list") return store.map((x) => ({ ...x }));
    if (cmd === "bead_show") return { bead: { ...b }, comments: comments.map((c) => ({ ...c })) };
    if (cmd === "host_name") return "Pat";
    if (cmd === "bead_set_priority") {
      if (makes) b!.priority = args!.priority as number;
      throw unread;
    }
    if (cmd === "bead_write") {
      const w = args!.write as { kind: string; status?: string; text?: string; assignee?: string; rank?: number | null };
      wrote.push(w.kind === "rank" ? `${args!.bead}=${w.rank}` : w.kind);
      if (makes && w.kind === "rank") b!.rank = w.rank;
      if (makes && w.kind === "status") b!.status = w.status!;
      if (makes && w.kind === "assignee") b!.assignee = w.assignee || null;
      if (makes && w.kind === "comment") comments.push({ author: "Pat", text: w.text!, created_at: "2026-12-22T10:00:00Z" });
      throw unread;
    }
    return null;
  });
  const tell = vi.fn(async (_: string) => true);
  const el = boardView(hostProject, call as never, false, tell);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  return { el, hold, tell, wrote, call };
};
const drag = (el: HTMLElement, id: string, column: string) => {
  const at = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: x / 4 });
  el.querySelector(`.lane .card[data-bead-id="${id}"]`)!.dispatchEvent(at("pointerdown", 0));
  const lane = el.querySelector(`.lane[data-column="${column}"]`)!;
  lane.dispatchEvent(at("pointermove", 40));
  lane.dispatchEvent(at("pointerup", 40));
};
const lane = (el: HTMLElement, id: string) => el.querySelector(`.lane .card[data-bead-id="${id}"]`)?.closest<HTMLElement>(".lane")?.dataset.column;
const toast = (el: HTMLElement) => el.querySelector(".board-toast")?.textContent ?? "";
const pill = (el: HTMLElement) => el.querySelector<HTMLElement>(".card .prio")!;
const pickPriority = (el: HTMLElement, n: number) => {
  pill(el).click();
  el.querySelectorAll<HTMLElement>(".prio-menu button")[n].click();
};

it("a priority the server may have taken stays until the next read, and isn't said to have failed", async () => {
  const { el, hold } = await board([task()]);
  hold.lists = [];
  pickPriority(el, 0);
  await vi.waitFor(() => expect(el.querySelector(".board-flash")?.textContent).toBe("Yoke can't tell whether task-1's priority was changed."));
  expect(pill(el).textContent).toBe("P0");
  await vi.waitFor(() => expect(hold.lists).toHaveLength(1));
  hold.lists[0]();
  await new Promise((r) => setTimeout(r, 0));
  expect(pill(el).textContent).toBe("P0");
  expect(el.textContent).not.toContain("Couldn't change");
});

it("a priority the server didn't take after all goes back once the list is read", async () => {
  const { el } = await board([task()], false);
  pickPriority(el, 0);
  await vi.waitFor(() => expect(el.querySelector(".board-flash")?.textContent).toContain("can't tell"));
  await vi.waitFor(() => expect(pill(el).textContent).toBe("P2"));
});

it("a task that may have moved is read again, and says no agent was told", async () => {
  const { el, tell, wrote } = await board([task({ assignee: "eng" })]);
  drag(el, "yoke-1", "done");
  await vi.waitFor(() => expect(toast(el)).toBe("Yoke can't tell whether that change to task-1 was made, so it didn't tell the Concierge."));
  await vi.waitFor(() => expect(lane(el, "yoke-1")).toBe("done"));
  expect(wrote).toEqual(["status"]);
  expect(tell).not.toHaveBeenCalled();
});

it("an assignee the server may have taken isn't put back before the next read", async () => {
  const { el, hold } = await board([task()]);
  el.querySelector<HTMLElement>(".card .t")!.click();
  const row = () => el.querySelector<HTMLElement>(".drawer .arci-row-r");
  await vi.waitFor(() => expect(optionTexts(row())).toContain("Pat"));
  hold.lists = [];
  selectPerson(row(), "Pat");
  await vi.waitFor(() => expect(toast(el)).toBe("Yoke can't tell whether that change to task-1 was made."));
  // The save has ended, and no read has: the picker can be used again and still shows the pick.
  await vi.waitFor(() => expect(row()!.querySelector<HTMLButtonElement>('button[aria-label^="Remove Pat"]')?.disabled).toBe(false));
  expect(selectedPerson(row())).toBe("Pat");
  expect(peopleBox(row())).toBeNull();
  expect(el.textContent).not.toContain("Couldn't change");
});

it("an approval that may have been posted shows from the task's own comments, so nobody posts it twice", async () => {
  const ask = { author: "eng", text: "Unblock: approve the staging deploy.", created_at: "2026-12-22T09:00:00Z" };
  const { el, tell, wrote } = await board([task({ status: "blocked", labels: ["needs-you"] })], true, [ask]);
  el.querySelector<HTMLElement>(".card .t")!.click();
  const approve = () => [...el.querySelectorAll<HTMLButtonElement>(".drawer button")].find((b) => b.textContent === "Approve");
  await vi.waitFor(() => expect(approve()).toBeDefined());
  approve()!.click();
  await vi.waitFor(() => expect(toast(el)).toContain("Yoke can't tell whether that change to task-1 was made, so it didn't tell the Concierge."));
  await vi.waitFor(() => expect(el.querySelector(".drawer")!.textContent).toContain(APPROVED));
  await vi.waitFor(() => expect(approve()).toBeUndefined());
  expect(wrote).toEqual(["comment"]);
  expect(tell).not.toHaveBeenCalled();
});

it.each([
  { makes: true, then: ["yoke-c", "yoke-a", "yoke-b"] },
  { makes: false, then: ["yoke-a", "yoke-b", "yoke-c"] },
])("an epic's new rank the server may have taken isn't written back (taken: $makes)", async ({ makes, then }) => {
  const epic = (id: string, rank: number) => task({ id, rank, title: id, issue_type: "epic" });
  const { el, hold, wrote } = await board([epic("yoke-a", 1), epic("yoke-b", 2), epic("yoke-c", 3)], makes);
  const order = () => [...el.querySelectorAll<HTMLElement>(".lane .epic-card")].map((e) => e.dataset.epic);
  await vi.waitFor(() => expect(order()).toEqual(["yoke-a", "yoke-b", "yoke-c"]));
  hold.lists = [];
  el.querySelector<HTMLElement>('[data-epic="yoke-c"] .rank')!.click();
  el.querySelector<HTMLElement>(".rank-menu button")!.click();
  await vi.waitFor(() => expect(toast(el)).toBe("Yoke can't tell whether that change to epic-c was made, so the new order may be only partly saved."));
  await vi.waitFor(() => expect(hold.lists!.length).toBeGreaterThan(0));
  // Until a read says what the server has, the Board keeps the order that was picked.
  expect(order()).toEqual(["yoke-c", "yoke-a", "yoke-b"]);
  const waiting = hold.lists;
  hold.lists = null;
  waiting.forEach((go) => go());
  await vi.waitFor(() => expect(order()).toEqual(then));
  expect(wrote).toEqual(["yoke-c=1"]);
});
