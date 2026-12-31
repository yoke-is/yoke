// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ names: {} as Record<string, string> }));
vi.mock("../app", () => ({ render: vi.fn(), call: vi.fn(), state: { projects: [{ id: "p" }], joined: [] } }));
vi.mock("../chat", () => ({ chat: { threads: new Map() }, sendMessage: vi.fn() }));
vi.mock("../role", () => ({ isGuestIn: () => true, joinedIn: () => ({ member: "me", admitted: true, access: "collaborator", host_id: "host", host: { name: "Marlow" }, channels: { names: app.names } }) }));
vi.mock("../people", () => ({ projectPeople: () => [{ id: "host", name: "Marlow" }, { id: "me", name: "Me", self: true }, { id: "kim", name: "Kim Lee" }, { name: "Noor" }] }));
vi.mock("../room", () => ({ roomMembers: () => null }));
vi.mock("./channelsPanel", () => ({ showChannel: vi.fn(), channelsOf: () => ({ channels: [], placed: {} }) }));
import { dmLists, dmName } from "../dm";
import { recipients } from "./newChat";

it("New chat names an invited person's people as the conversation's title does", () => {
  dmLists.set("p", { me: "me", conversations: [] });
  const listed = () => recipients({ id: "p" } as never).map((r) => [r.id, r.name]);
  // Their group's name for someone comes before the project's list; an id is no name.
  for (const [names, kim] of [[{ kim: "Kim Park" }, "Kim Park"], [{ kim: "kim" }, "Kim Lee"], [{}, "Kim Lee"]] as const) {
    app.names = names;
    expect(listed()).toEqual([["kim", kim], ["host", "Marlow"]]);
    expect(dmName("p", "kim")).toBe(kim);
  }
});
