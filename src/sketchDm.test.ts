// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { observeStop } from "./stopSignal";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), guest: false, joined: {} as Record<string, unknown>, people: [] as unknown[], list: undefined as unknown, channels: [] as unknown[] }));
vi.mock("./chat", () => ({ chat: { threads: new Map([["p", [{ author: { id: "m8", name: "Noor" } }, { author: { id: "me", name: "Me" } }, { author: { id: "m8", name: "Noor" } }, { type: "sent" }]]]) } }));
vi.mock("./role", () => ({ isGuestIn: () => app.guest, joinedIn: () => app.joined }));
vi.mock("./people", () => ({ projectPeople: () => app.people }));
vi.mock("./components/channelsPanel", () => ({ channelsOf: () => ({ channels: app.channels, placed: {} }) }));
vi.mock("./dm", () => ({
  UNNAMED: "Someone",
  dmLists: { get: () => app.list },
  dmName: (_p: string, id: string) => ({ host: "Marlow", m7: "Tamsin", m8: "Noor", m5: "Quiet Kim" })[id] ?? "Someone",
  openDm: vi.fn(),
  sendPictureDm: (...a: unknown[]) => app.call(...a),
}));
import { andList, dmGroups, dmPeople, sketchSender } from "./sketchDm";

const p = { id: "p" } as never;
const talk = (id: string) => ({ me: "me", conversations: [{ with: id, unread: 0, last: {} }] });
const ada = { id: "m1", name: "Ada" }, bo = { id: "m2", name: "Bo" };
beforeEach(() => {
  observeStop(false);
  app.call.mockReset().mockResolvedValue(null);
  Object.assign(app, { guest: false, joined: {}, people: [], list: undefined, channels: [] });
});

it("the host can pick everyone let in, not themselves, nor someone removed they once wrote to, nor someone with no name", () => {
  app.list = talk("gone");
  app.people = [{ name: "Marlow", self: true }, ada, bo, { id: "m3", name: "Someone with no name" }];
  expect(dmPeople(p).map((x) => x.name)).toEqual(["Ada", "Bo"]);
});

it("an invited person can pick the owner and whoever wrote in the chat or to them, never a name with no id", () => {
  Object.assign(app, { guest: true, joined: { member: "me", admitted: true, access: "collaborator", host_id: "host" }, people: [{ name: "Marlow" }, { name: "Me", self: true }, { name: "Kim" }], list: { me: "me", conversations: [...talk("m7").conversations, ...talk("nameless").conversations] } });
  expect(dmPeople(p).map((x) => [x.id, x.name])).toEqual([["host", "Marlow"], ["m7", "Tamsin"], ["m8", "Noor"]]);
  // A Viewer can only answer.
  app.joined.access = "viewer";
  app.list = talk("m7");
  expect(dmPeople(p).map((x) => x.id)).toEqual(["m7"]);
  // Nor can anyone the project doesn't let in.
  for (const no of [{ admitted: false }, { removed: true }, { not_let_in: true }, { other_account: true }]) {
    app.joined = { member: "me", admitted: true, access: "collaborator", host_id: "host", ...no };
    expect(dmPeople(p)).toEqual([]);
  }
});

it("an invited person can pick someone the owner's Yoke names with an id, and the owner only once", () => {
  Object.assign(app, { guest: true, joined: { member: "me", admitted: true, access: "collaborator", host_id: "host" }, people: [{ id: "host", name: "Marlow", host: true }, { id: "me", name: "Me", self: true }, { id: "m5", name: "Quiet Kim" }] });
  expect(dmPeople(p).map((x) => [x.id, x.name])).toEqual([["host", "Marlow"], ["m5", "Quiet Kim"], ["m8", "Noor"]]);
  // A Viewer can only answer, whoever they know by name.
  app.joined.access = "viewer";
  expect(dmPeople(p)).toEqual([]);
});

it("a group holds those of its people who can be written to, and says how many it has", () => {
  app.people = [{ name: "Marlow", self: true }, ada, bo];
  app.channels = [{ id: "general", name: "General" }, { id: "g1", name: "Engineering", people: ["m1", "m2", "waiting"] }, { id: "g2", name: "Left", people: ["gone"] }, { id: "g3", name: "Just me", people: [] }];
  expect(dmGroups(p, dmPeople(p))).toEqual([{ id: "g1", name: "Engineering", people: ["m1", "m2"], size: 3 }]);
});

it("an invited person's group reaches its owner and people who never wrote, not themselves", () => {
  Object.assign(app, { guest: true, joined: { member: "me", admitted: true, access: "collaborator", host_id: "host", channels: { names: { me: "Me", m5: "Quiet Kim", m9: "m9" } } } });
  // As guestChannels gives them: the owner by a word, and never the person here.
  app.channels = [{ id: "g1", name: "Design", people: ["host", "m5", "m9"] }];
  expect(dmPeople(p).map((x) => x.name)).toEqual(["Marlow", "Quiet Kim", "Noor"]);
  expect(dmGroups(p, dmPeople(p))).toEqual([{ id: "g1", name: "Design", people: ["host", "m5"], size: 3 }]);
  // A Viewer can only answer, so a group holds only those who wrote to them.
  app.joined.access = "viewer";
  app.list = talk("m5");
  expect(dmGroups(p, dmPeople(p))[0].people).toEqual(["m5"]);
});

it("sends each person the words and picture, and again only to those it didn't reach", async () => {
  const send = sketchSender(p);
  const s1 = { scene: "s1", note: "Move the logo" };
  const png = new Blob(["picture"]);
  app.call.mockImplementation(async (_p: string, to: string) => (to === "m2" ? "Yoke couldn't send that." : null));
  await expect(send(s1, "Move the logo", png, [ada, bo])).rejects.toThrow("On its way to Ada. Couldn't send to Bo: Yoke couldn't send that.");
  app.call.mockClear().mockResolvedValue(null);
  // Kept as a draft meanwhile, it is still the same sketch.
  await send({ ...s1, entry: "h1" }, "Move the logo", png, [ada, bo]);
  expect(app.call.mock.calls).toEqual([["p", "m2", "Move the logo", "data:image/png;base64,cGljdHVyZQ=="]]);
  // A changed sketch is a new one for everyone.
  app.call.mockClear();
  await send({ ...s1, scene: "s2" }, "Move the logo", png, [ada, bo]);
  expect(app.call.mock.calls.map((c) => c[1])).toEqual(["m1", "m2"]);
});

it("Stop between two people ends the sending there", async () => {
  app.call.mockImplementation(async () => (observeStop(true), null));
  await expect(sketchSender(p)({ scene: "s1", note: "Look" }, "Look", new Blob(["x"]), [ada, bo])).rejects.toThrow("On its way to Ada. Couldn't send to Bo: Everything is stopped.");
  expect(app.call).toHaveBeenCalledTimes(1);
});

it("lists names as a sentence does", () => {
  expect([["Ada"], ["Ada", "Bo"], ["Ada", "Bo", "Cy"]].map(andList)).toEqual(["Ada", "Ada and Bo", "Ada, Bo and Cy"]);
});
