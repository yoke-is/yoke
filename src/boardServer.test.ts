// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
afterEach(() => stopBoard());

/** The Board of a project on the server, with its first task open. */
async function board(write: boolean) {
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : cmd === "bead_show" ? { bead: beads[0], comments: [{ author: "Hana", text: "Soon", created_at: null }] } : "Vera");
  const links = { mentions: () => [], show: () => {}, server: () => ({ write, people: ["Hana", "Vera"] }), discuss: async () => null, mayDiscuss: () => write };
  const el = boardView(room, call as never, true, async () => true, undefined, links as never);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-comment .text")?.textContent).toBe("Soon"));
  return { el, call };
}

it("lets someone who may work add a task, hand it over and write about it", async () => {
  const { el, call } = await board(true);
  const holder = el.querySelector<HTMLSelectElement>(".drawer .server-task-holder")!;
  expect([...holder.options].map((o) => o.value)).toEqual(expect.arrayContaining(["", "Hana", "Vera"]));
  holder.value = "Vera";
  holder.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "assignee", assignee: "Vera" } }));
  const title = el.querySelector<HTMLInputElement>(".new-task-title")!;
  title.value = "Water";
  title.dispatchEvent(new Event("input"));
  el.querySelector<HTMLFormElement>(".new-task")!.requestSubmit();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_create", { id: room.id, title: "Water" }));
  // The box on screen afterwards, not the one pressed, is empty and ready for the next.
  await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>(".new-task-add")!.disabled).toBe(false));
  expect(el.querySelector<HTMLInputElement>(".new-task-title")!.value).toBe("");
  const status = el.querySelector<HTMLSelectElement>(".drawer .server-task-status")!;
  status.value = "done";
  status.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: room.id, bead: beads[0].id, write: { kind: "status", status: "closed" } }));
  expect(el.querySelector(".drawer .task-compose .vc-text")).not.toBeNull();
  expect(el.textContent).not.toMatch(/Concierge|project owner/);
});

it("gives a viewer the comments and nothing that changes a task or writes about it", async () => {
  const { el } = await board(false);
  expect(el.querySelector(".new-task, .task-compose, .server-task-status, .server-task-holder, [data-drag], input.task-title")).toBeNull();
});
