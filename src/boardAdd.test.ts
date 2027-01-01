// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boardFilters, boardView, openBead, stopBoard } from "./board";
import type { Bead } from "./boardLogic";
import { keepingFocus } from "./dom";
import type { DiscussionLine } from "./epicDiscussionLogic";
import type { Project } from "./logic";
import { beads, cardBox, room, typeInCard } from "./boardTestFixtures";

const proj: Project = { id: "p-add", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

/** A host's Board whose `bead_create` answers as `create` does, adding what it makes to the list. */
async function board(create: () => Promise<string>, project = proj, links?: Parameters<typeof boardView>[5]) {
  const list: Bead[] = [{ ...beads[0] }];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [...list];
    if (cmd === "bead_show") return { bead: list.find((b) => b.id === args!.bead), comments: [] };
    if (cmd === "bead_create") {
      const id = await create();
      list.push({ ...beads[0], id, title: args!.title as string, issue_type: args!.kind as string });
      return id;
    }
    return cmd === "bead_write" ? "DROdio" : null;
  });
  const el = boardView(project, call as never, false, undefined, undefined, links);
  const bar = boardFilters(project.id)!;
  document.body.append(bar, el);
  await vi.waitFor(() => expect(bar.querySelector(".filter-btn")).not.toBeNull());
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", expect.anything()));
  if (project === proj) await vi.waitFor(() => expect(bar.querySelector(".add-item")).not.toBeNull());
  const press = (kind: string) => bar.querySelector<HTMLButtonElement>(`.add-item[aria-label="New ${kind}"]`)!.click();
  const field = () => bar.querySelector<HTMLInputElement>(".new-item-title")!;
  const type = (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event("input"));
  };
  const submit = () => bar.querySelector<HTMLFormElement>(".new-item")!.dispatchEvent(new Event("submit", { cancelable: true }));
  const made = () => call.mock.calls.filter(([cmd]) => cmd === "bead_create").map(([, args]) => args);
  return { el, bar, call, press, field, type, submit, made };
}

it.each([["epic", "epic-new1"], ["task", "task-new1"]])("adds a new %s of that type and opens it, though the filters hide it", async (kind, label) => {
  localStorage.setItem("yoke.board.facets.p-add", JSON.stringify({ size: "XL", priority: null, risk: null }));
  const b = await board(async () => "yoke-new1");
  b.press(kind);
  expect(document.activeElement).toBe(b.field());
  b.type("  Plan the launch ");
  b.submit();
  await vi.waitFor(() => expect(b.el.querySelector(".board-toast")?.textContent).toContain(`Added ${label}.`));
  expect(b.made()).toEqual([{ id: "p-add", title: "Plan the launch", kind }]);
  await vi.waitFor(() => expect(b.el.querySelector<HTMLInputElement>(".drawer input.task-title, .drawer .task-title")).not.toBeNull());
  expect(b.bar.querySelector(".new-item")).toBeNull();
  expect(b.el.querySelector(".lanes .card")).toBeNull();
  b.el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
  await vi.waitFor(() => expect(b.call).toHaveBeenCalledWith("bead_write", { id: "p-add", bead: "yoke-new1", write: { kind: "status", status: "closed" } }));
});

it("adds nothing on Cancel or Escape, and Cancel drops what was typed", async () => {
  const b = await board(async () => "yoke-new1");
  b.press("task");
  b.type("Half a thought");
  b.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(b.bar.querySelector(".new-item")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Task");
  b.press("task");
  expect(b.field().value).toBe("Half a thought");
  b.bar.querySelector<HTMLButtonElement>(".new-item-cancel")!.click();
  b.press("task");
  expect(b.field().value).toBe("");
  b.submit();
  expect(b.made()).toEqual([]);
});

it("adds once however often it is sent, and keeps the words when it fails", async () => {
  let fail!: (e: unknown) => void;
  const b = await board(() => new Promise((_, no) => (fail = no)));
  b.press("epic");
  b.type("Launch");
  b.submit();
  b.submit();
  expect(b.bar.querySelector<HTMLButtonElement>(".new-item-add")!.disabled).toBe(true);
  expect(b.made()).toHaveLength(1);
  fail({ kind: "refused", message: "bd is busy" });
  await vi.waitFor(() => expect(b.bar.querySelector('.new-item [role="alert"]')?.textContent).toContain("Couldn't add the epic: "));
  expect(b.field().value).toBe("Launch");
  expect(b.bar.querySelector<HTMLButtonElement>(".new-item-add")!.disabled).toBe(false);
  b.submit();
  expect(b.made()).toHaveLength(2);
});

it("says a failure in a toast when the form was closed meanwhile, and keeps the words", async () => {
  let fail!: (e: unknown) => void;
  const b = await board(() => new Promise((_, no) => (fail = no)));
  b.press("task");
  b.type("Water");
  b.submit();
  document.body.click();
  expect(b.bar.querySelector(".new-item")).toBeNull();
  fail({ kind: "refused", message: "bd is busy" });
  await vi.waitFor(() => expect(b.el.querySelector(".board-toast")?.textContent).toContain("Couldn't add the task: "));
  b.press("task");
  expect(b.field().value).toBe("Water");
});

it("says one that may have been added needs a look first, and keeps the words", async () => {
  const b = await board(async () => { throw { kind: "unconfirmed", message: "not confirmed: timed out" }; });
  b.press("task");
  b.type("Water");
  b.submit();
  await vi.waitFor(() => expect(b.bar.querySelector('.new-item [role="alert"]')?.textContent).toBe("The task may have been added. Check the Board before adding it again."));
  expect(b.field().value).toBe("Water");
});

it.each(["closed the form", "opened another task"])("doesn't open the new item over someone who %s meanwhile", async (did) => {
  let made!: (id: string) => void;
  const b = await board(() => new Promise((yes) => (made = yes)));
  b.press("task");
  b.type("Water");
  b.submit();
  if (did === "closed the form") document.body.click();
  else await openBead("demo-1");
  made("yoke-new1");
  await vi.waitFor(() => expect(b.el.querySelector(".board-toast")?.textContent).toContain("Added task-new1."));
  await new Promise((r) => setTimeout(r));
  expect(b.call.mock.calls.filter(([cmd, args]) => cmd === "bead_show" && args!.bead === "yoke-new1")).toEqual([]);
});

it("keeps a message half written on the open card when the new item opens over it", async () => {
  const b = await board(async () => "yoke-new1", proj, { mentions: () => [], show: vi.fn(), refer: vi.fn(), discuss: vi.fn(async () => null) });
  openBead("demo-1");
  await vi.waitFor(() => expect(cardBox(b.el)).not.toBeNull());
  typeInCard(b.el, "Half a message");
  b.press("task");
  b.type("Water");
  b.submit();
  await vi.waitFor(() => expect(b.el.querySelector<HTMLElement>(".drawer")!.dataset.card).toBe("yoke-new1"));
  await vi.waitFor(() => expect(cardBox(b.el)?.value).toBe(""));
  openBead("demo-1");
  await vi.waitFor(() => expect(cardBox(b.el)?.value).toBe("Half a message"));
});

it("keeps the focus and the caret when a message about the open card redraws the Board inside the window's redraw", async () => {
  const lines: DiscussionLine[] = [];
  const b = await board(async () => "yoke-new1", proj, { mentions: () => [], show: vi.fn(), discussion: () => [...lines], discuss: async () => null });
  openBead("demo-1");
  await vi.waitFor(() => expect(b.el.querySelector(".drawer .card-discussion")).not.toBeNull());
  b.press("task");
  b.type("Water the");
  const before = b.field();
  before.setSelectionRange(5, 5);
  lines.push({ key: "m1", turn: "m1", who: "otter", at: 1, text: "Working on it", reply: false });
  // As the window redraws: the Board first, then the filter row goes in a new bar.
  keepingFocus(() => {
    boardView(proj, b.call as never);
    const bar = document.createElement("div");
    bar.append(b.bar);
    document.body.prepend(bar);
  });
  expect(b.field()).not.toBe(before);
  expect(document.activeElement).toBe(b.field());
  expect([b.field().value, b.field().selectionStart]).toEqual(["Water the", 5]);
});

it("offers no button where Yoke can't add: tasks kept in Linear or Postgres, or a guest's copy of a host's Board", async () => {
  for (const tasks of ["linear", "postgres"] as const) {
    const b = await board(async () => "x", { ...proj, task_tracker: tasks });
    expect(b.bar.querySelector(".filter-btn")).not.toBeNull();
    expect(b.bar.querySelector(".add-item")).toBeNull();
    stopBoard();
  }
  const el = boardView(room, (async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, true);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  expect(boardFilters(room.id)!.querySelector(".add-item")).toBeNull();
});
