// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { observeStop } from "./stopSignal";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), guest: false, joined: {} as Record<string, unknown>, people: [] as unknown[], list: undefined as unknown }));
vi.mock("./chat", () => ({ chat: { threads: new Map([["p", [{ author: { id: "m8", name: "Noor" } }, { author: { id: "me", name: "Me" } }, { author: { id: "m8", name: "Noor" } }, { type: "sent" }]]]) } }));
vi.mock("./role", () => ({ isGuestIn: () => app.guest, joinedIn: () => app.joined }));
vi.mock("./people", () => ({ projectPeople: () => app.people, ringIn: (_p: unknown, who: { id: string }) => `${who.id}'s colour` }));
vi.mock("./dm", () => ({
  dmLists: { get: () => app.list },
  dmName: (_p: string, id: string) => ({ host: "Marlow", m7: "Tamsin", m8: "Noor" })[id] ?? "Someone",
  openDm: vi.fn(),
  sendPictureDm: (...a: unknown[]) => app.call(...a),
}));
import { andList, dmPeople, sketchSender } from "./sketchDm";

const p = { id: "p" } as never;
const talk = (id: string) => ({ me: "me", conversations: [{ with: id, unread: 0, last: {} }] });
const ada = { id: "m1", name: "Ada" }, bo = { id: "m2", name: "Bo" };
beforeEach(() => {
  observeStop(false);
  app.call.mockReset().mockResolvedValue(null);
  Object.assign(app, { guest: false, joined: {}, people: [], list: undefined });
});

it("the host can pick everyone let in, not themselves, nor someone removed they once wrote to", () => {
  app.list = talk("gone");
  app.people = [{ name: "Marlow", self: true }, ada, bo];
  expect(dmPeople(p).map((x) => [x.name, x.ring])).toEqual([["Ada", "m1's colour"], ["Bo", "m2's colour"]]);
});

it("an invited person can pick the owner and whoever wrote in the chat or to them, never a name with no id", () => {
  Object.assign(app, { guest: true, joined: { member: "me", access: "collaborator", host_id: "host" }, people: [{ name: "Marlow" }, { name: "Me", self: true }, { name: "Kim" }], list: talk("m7") });
  expect(dmPeople(p).map((x) => [x.id, x.name, x.ring])).toEqual([["host", "Marlow", "host's colour"], ["m7", "Tamsin", "m7's colour"], ["m8", "Noor", "m8's colour"]]);
  // A Viewer can only answer.
  app.joined.access = "viewer";
  expect(dmPeople(p).map((x) => x.id)).toEqual(["m7"]);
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
