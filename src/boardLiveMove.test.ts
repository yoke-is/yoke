// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { hostTask } from "./boardTestFixtures";

vi.mock("./app", () => ({ state: { relayUp: false } }));
// The room's move, as Share draws it: a stand-in whose state the test sets.
const move = vi.hoisted(() => ({ key: "movable" as string }));
vi.mock("./room", () => ({
  liveServerMoveKey: () => move.key,
  liveServerMove: () => {
    if (move.key === "none" || move.key === "unread") return null;
    if (move.key === "moved") {
      const done = document.createElement("span");
      done.textContent = "Sharing moved to Yoke's live server.";
      return done;
    }
    const b = document.createElement("button");
    b.textContent = move.key === "confirming" ? "Move sharing" : "Move sharing to the live server";
    return b;
  },
}));

const project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local" as const, name: "kitchen" } };
const ask = "Unblock:\nThe blocker: The project is still saved on the old staging server.\nProposed fix: Move the project to the live server.\nWhat you can do: open the project's menu and choose Move to the live server.";

async function openTask(room = false) {
  const call = vi.fn(async (cmd: string) => {
    const bead = { ...hostTask, labels: ["needs-you"] };
    if (cmd === "beads_list") return [bead];
    if (cmd === "bead_show") return { bead, comments: [{ author: "sous", text: ask, created_at: "2026-12-18T17:43:00Z" }] };
    if (cmd === "host_name") return "DROdio";
    return null;
  });
  const draw = () => boardView(project, call as never, room, undefined, undefined, { mentions: () => [], show: vi.fn() });
  document.body.append(draw());
  await openBead(hostTask.id);
  return draw;
}
const offered = () => document.querySelector(".drawer .unblock.needs-you .unblock-move")?.textContent ?? null;

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
  move.key = "movable";
});

it("offers the room's move in a task that asks for it, and redraws it as the move goes on", async () => {
  const draw = await openTask();
  await vi.waitFor(() => expect(offered()).toBe("Move sharing to the live server"));
  document.querySelector<HTMLElement>(".drawer .unblock-move button")!.focus();
  // The app redraws after each step of the move; the board draws the task's control again.
  move.key = "confirming";
  draw();
  expect(offered()).toBe("Move sharing");
  expect(document.activeElement?.textContent).toBe("Move sharing");
  move.key = "moved";
  draw();
  expect(offered()).toBe("Sharing moved to Yoke's live server.");
});

it("offers nothing to an invited person, and nothing while the room has no move", async () => {
  await openTask(true);
  await vi.waitFor(() => expect(document.querySelector(".drawer .unblock.needs-you")).not.toBeNull());
  expect(offered()).toBeNull();
  stopBoard();
  document.body.replaceChildren();
  move.key = "none";
  await openTask();
  await vi.waitFor(() => expect(document.querySelector(".drawer .unblock.needs-you")).not.toBeNull());
  expect(offered()).toBeNull();
});
