// @vitest-environment happy-dom
// The Viewers a shared project's host sends by name, in an invited person's window.
import { beforeEach, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke" };
let sent: unknown = null;
const app = {
  call: vi.fn(async (cmd: string) => (cmd === "room_accountable" ? sent : null)),
  render: vi.fn(),
  state: { role: "guest", joined: [] as unknown[], projects: [p] },
};
vi.mock("./app", () => app);

/** Everyone the window lists once the host's answer is in, and the handle each is offered by. */
async function listed(joined: object) {
  // This Mac has joined another project first, where it is known by another id.
  app.state.joined = [{ room: "elsewhere", member: "m3", name: "Lee", admitted: true }, { room: "p", host: { name: "Ana Lee" }, admitted: true, ...joined }];
  const { peopleMentions, projectPeople } = await import("./people");
  projectPeople(p as never);
  await new Promise((r) => setTimeout(r, 0));
  return peopleMentions(p as never, []).map((m) => [m.handle, m.label]);
}

const sam = { member: "m9", name: "Sam", access: "collaborator" };
const people = ["Ana Lee", "Mark Smith", "Sam"];

beforeEach(() => vi.resetModules());

it("offers a member the Viewers the host sends, after who may be Accountable", async () => {
  sent = { host: "Ana Lee", people, viewers: [{ id: "m2", name: "Kim Park" }, null, "x", { id: "m5" }, { name: "Nobody" }] };
  expect(await listed(sam)).toEqual([["Ana", "Ana Lee"], ["Ana-Lee", "Ana Lee"], ["Sam", "Sam"], ["Mark", "Mark Smith"], ["Mark-Smith", "Mark Smith"], ["Kim", "Kim Park"], ["Kim-Park", "Kim Park"]]);
});

it("draws a Viewer in the colour of their account, and someone sent by name alone in none", async () => {
  sent = { host: "Ana Lee", people, viewers: [{ id: "m2", name: "Kim Park" }] };
  await listed({ ...sam, rings: { m9: "#7c3aed" } });
  const { projectPeople } = await import("./people");
  const { ringFor } = await import("./ringLogic");
  const ring = (name: string) => projectPeople(p as never).find((x) => x.name === name)?.ring;
  expect([ring("Kim Park"), ring("Mark Smith")]).toEqual([ringFor({ id: "m2", name: "Kim Park" }), undefined]);
  // One they chose is theirs at once, with no new list from the host.
  app.state.joined = app.state.joined.map((v) => ({ ...(v as object), rings: { m2: "#a61b1b" } }));
  expect(ring("Kim Park")).toBe("#a61b1b");
});

it("offers the others as before when the host's Yoke sends no Viewers", async () => {
  sent = { host: "Ana Lee", people };
  expect(await listed(sam)).toEqual([["Ana", "Ana Lee"], ["Ana-Lee", "Ana Lee"], ["Sam", "Sam"], ["Mark", "Mark Smith"], ["Mark-Smith", "Mark Smith"]]);
});

it("lists a Viewer once in their own window, also under a name they have since changed", async () => {
  sent = { host: "Ana Lee", people: ["Ana Lee"], viewers: [{ id: "m2", name: "Kimberly Park" }, { id: "m3", name: "Lee" }] };
  expect(await listed({ member: "m2", name: "Kim Park", access: "viewer" })).toEqual([["Ana", "Ana Lee"], ["Ana-Lee", "Ana Lee"], ["Kim", "Kim Park"], ["Kim-Park", "Kim Park"], ["Lee", "Lee"]]);
});
