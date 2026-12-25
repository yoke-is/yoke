// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";
import type { Person } from "../peopleMentionLogic";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
let people: Person[] = [];
vi.mock("../people", async (original) => {
  const { personMentions } = await import("../peopleMentionLogic");
  return { ...(await original<object>()), peopleMentions: (p: { id: string }, taken: Iterable<string>) => personMentions(p.id, people, taken) };
});

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

beforeAll(async () => {
  await import("./chatView");
}, 30_000);

it("lists a thread that names you by your whole name with a space, read again when who is in the project changes", async () => {
  const { chat } = await import("../chat");
  const { threadsView } = await import("./chatView");
  app.state.projects = [p];
  const bo = { id: "m2", name: "Bo", role: "guest" as const };
  chat.threads.set("p", [
    { type: "sent", id: "m1", at: 1, text: "@Sam Rivera can you look?", to: "p", label: "Concierge", author: bo },
    { type: "reply", id: "m1", at: 2, file: "m1-2.md", seq: null, is_final: true, text: "Noted." },
  ]);
  const listed = () => [...threadsView(p as never).querySelectorAll<HTMLElement>(".threads-item")].map((x) => x.dataset.thread);
  // No one here has that whole name yet, so its first word is the one it names.
  const sam = { name: "Sam", self: true };
  people = [sam, { id: "m2", name: "Bo" }];
  expect(listed()).toEqual(["m1"]);
  people = [sam, { id: "m2", name: "Bo" }, { id: "m3", name: "Sam Rivera" }];
  expect(listed()).toEqual([]);
  people = [{ name: "Sam Rivera", self: true }, { id: "m2", name: "Bo" }, { id: "m3", name: "Sam Lee" }];
  expect(listed()).toEqual(["m1"]);
});
