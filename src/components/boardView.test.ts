// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const p = vi.hoisted(() => ({ id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } }));
const board = vi.hoisted(() => vi.fn((..._args: unknown[]) => document.createElement("div")));
const owned = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("./ownerAgents", async (real) => ({ ...(await real<typeof import("./ownerAgents")>()), listedOwnerAgents: () => owned.list }));
const sendMessage = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
vi.mock("../app", () => ({ call: vi.fn(async () => null), render: vi.fn(), setView: vi.fn(), showNotice: vi.fn(), state: { role: "host", projects: [p], selected: "p", status: new Map(), mode: { kind: "view" } } }));
vi.mock("../board", async (real) => ({ ...(await real<typeof import("../board")>()), boardView: board }));
vi.mock("../chat", async (real) => ({ ...(await real<typeof import("../chat")>()), sendMessage }));
import { onUsed } from "../called";
import { state } from "../app";
import { taskDetailsView } from "./boardView";

it("counts what is said in a task's discussion once, and not one that didn't go", async () => {
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  taskDetailsView(p as never, () => {}, () => {});
  const { discuss } = board.mock.calls[0].find((a) => !!a && typeof a === "object" && "discuss" in a) as { discuss: (id: string, words: string, epic: boolean) => Promise<string | null> };
  expect(await discuss("yoke-1", "Why now?", false)).toBeNull();
  expect(counted).toEqual(["message_sent"]);
  sendMessage.mockResolvedValueOnce(false);
  expect(await discuss("yoke-1", "Why now?", false)).toBe("Not sent.");
  expect(counted).toHaveLength(1);
});

it("a task's start hint names a Concierge only in a project that has one", () => {
  const none = { kitchen_id: "", agents: [] };
  const hint = (project: typeof p) => {
    state.status.set(project.id, none as never);
    taskDetailsView(project, () => {}, () => {});
    return (board.mock.lastCall![7] as () => string | null)();
  };
  expect(hint({ ...p, id: "g", kitchen: { host: "local", name: "no-swarm:g" } })).toBe("This project has no agents yet.");
  // Nor does it say there are none once an Admin has brought theirs.
  owned.list = [{ name: "finch", kind: "codex", member: "m1", owner: "Kim" }];
  expect(hint({ ...p, id: "g", kitchen: { host: "local", name: "no-swarm:g" } })).toBeNull();
  owned.list = [];
  expect(hint(p)).toBe("This project has no agents yet. Ask the Concierge to add an agent.");
  state.status.clear();
});

it.each([[0, false], [3, true]])("with %i of the host's tasks left out, an invited person's board says so: %s", async (omitted_beads, says) => {
  const { state } = await import("../app");
  Object.assign(state, { role: "guest", joined: [{ room: "p", omitted_beads, omitted_open_beads: 0 }] });
  board.mockClear();
  taskDetailsView(p as never, () => {}, () => {});
  const links = board.mock.calls[0].find((a) => !!a && typeof a === "object" && "tasksLeftOut" in a) as { tasksLeftOut: () => boolean };
  expect(links.tasksLeftOut()).toBe(says);
});
