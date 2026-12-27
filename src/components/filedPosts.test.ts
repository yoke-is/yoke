// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { ChannelsView } from "../channelsLogic";
import type { GuestView } from "../app";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
let channels: ChannelsView;
const call = vi.fn(async (cmd: string): Promise<unknown> => cmd === "channels_list" ? channels : null);
const app = { call, render: vi.fn(), setView: vi.fn(), initBeads: vi.fn(), refreshProject: vi.fn(), showNotice: vi.fn(), selectedProject: () => p,
  state: { role: "host", joined: [] as GuestView[], projects: [p], selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  document.body.replaceChildren();
  app.state.role = "host";
  app.state.joined = [];
  channels = { channels: [{ id: "general", name: "General", at: 0 }, { id: "product", name: "Product", at: 1 }], placed: { ask: "product", private: "secret" } };
});

async function setup(guest = false) {
  if (guest) app.state.joined = [{ room: "p", member: "me", name: "Sam", connected: true, host_online: true, admitted: true, access: "owner", removed: false, problem: null, omitted_beads: 0, outbox: [], channels: { ...channels, names: {} } }];
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const panel = await import("./channelsPanel");
  chat.beadIds.set("p", new Set(["yoke-abc"]));
  chat.filedFor.set("p", new Map([["ask", ["yoke-abc"]]]));
  chat.threads.set("p", [
    { type: "sent", id: "ask", at: 1, text: "Build this", to: "p", label: "AD" },
    { type: "reply", id: "ask", at: 2, file: "answer.md", is_final: true, text: "On it." },
    { type: "posted", id: "follow", at: 3, file: "follow.md", text: "task-abc explains the requested change." },
    { type: "posted", id: "private", at: 4, file: "private.md", text: "A private update for task-abc." },
  ] as never);
  const draw = () => document.body.replaceChildren(chatView(p as never));
  app.render.mockImplementation(draw);
  app.setView.mockImplementation(draw);
  panel.channelsOf("p");
  await vi.waitFor(() => expect(panel.channelsOf("p").channels).toHaveLength(channels.channels.length));
  panel.showChannel("p", "product");
  return { panel, chat, draw };
}

it("links Filed as to the later explanatory post and opens its own channel", async () => {
  const { panel } = await setup();
  const link = document.querySelector<HTMLButtonElement>(".filed .filed-post-link");
  expect(link, "the task pills need their explanatory post").not.toBeNull();
  expect(document.querySelector(".filed")?.textContent).toContain("#General");
  expect(link!.getAttribute("aria-label")).toContain(link!.textContent);
  link!.click();
  await vi.waitFor(() => expect(panel.currentChannel("p")).toBe("general"));
  expect(document.querySelector('[data-msg="follow#0"].shown')?.textContent).toContain("explains the requested change");
});

it("uses the joined project visibility on a Mac that also hosts projects", async () => {
  await setup(true);
  const links = [...document.querySelectorAll<HTMLButtonElement>(".filed .filed-post-link")];
  expect(links).toHaveLength(1);
  expect(links[0].getAttribute("aria-label")).toContain("#General");
  expect(document.querySelector(".filed")?.textContent).not.toContain("secret");
});

it("does not link a post in a channel the reader cannot see", async () => {
  const { chat, draw } = await setup(true);
  chat.threads.set("p", chat.threads.get("p")!.filter(e => e.id !== "follow"));
  draw();
  expect(document.querySelector(".filed .bead-pill")).not.toBeNull();
  expect(document.querySelector(".filed .filed-post-link")).toBeNull();
});

it("rechecks visibility when a previously visible link is pressed", async () => {
  channels.channels.push({ id: "design", name: "Design", at: 2 });
  channels.placed.follow = "design";
  const { panel } = await setup(true);
  const link = document.querySelector<HTMLButtonElement>(".filed .filed-post-link")!;
  expect(link.getAttribute("aria-label")).toContain("#Design");
  const joined = app.state.joined[0]!;
  app.state.joined = [{ ...joined, channels: { ...channels, channels: channels.channels.filter(c => c.id !== "design"), names: {} } }];
  link.click();
  expect(app.setView).not.toHaveBeenCalled();
  expect(panel.currentChannel("p")).toBe("product");
  expect(document.querySelector(".filed .filed-post-link")).toBeNull();
});

it("updates the link when its post moves without changing the message", async () => {
  const { draw } = await setup(true);
  expect(document.querySelector(".filed .filed-post-link")).not.toBeNull();
  const joined = app.state.joined[0]!;
  app.state.joined = [{ ...joined, channels: { ...channels, placed: { ...channels.placed, follow: "product" }, names: {} } }];
  draw();
  expect(document.querySelector(".filed .filed-post-link")).toBeNull();
});

it("adds the link when the explanatory post arrives after the ask was drawn", async () => {
  const { chat, draw } = await setup(true);
  const all = chat.threads.get("p")!;
  chat.threads.set("p", all.filter(e => e.type !== "posted"));
  draw();
  expect(document.querySelector(".filed .filed-post-link")).toBeNull();
  chat.threads.set("p", all);
  draw();
  expect(document.querySelector(".filed .filed-post-link")).not.toBeNull();
});

it("keeps the filed ask when a reaction changes only another answered message", async () => {
  const { chat, draw } = await setup(true);
  const { keepTurns } = await import("./chatView");
  const joined = app.state.joined[0]!;
  app.state.joined = [{ ...joined, channels: { ...channels, placed: { ...channels.placed, other: "product" }, names: {} } }];
  chat.threads.set("p", [...chat.threads.get("p")!,
    { type: "sent", id: "other", at: 5, text: "Another ask", to: "p", label: "AD" },
    { type: "reply", id: "other", at: 6, file: "other.md", is_final: true, text: "Done." },
  ] as never);
  draw();
  const link = document.querySelector(".filed .filed-post-link");
  expect(link).not.toBeNull();
  expect(document.querySelector('[data-msg="other"]')).not.toBeNull();
  keepTurns.made = 0;
  chat.threads.set("p", [...chat.threads.get("p")!,
    { type: "reaction", id: "reaction", at: 7, target: "message|other", emoji: "👍", on: true },
  ] as never);
  draw();
  expect(keepTurns.made).toBe(1);
  expect(document.querySelector(".filed .filed-post-link")).toBe(link);
});

it("removes a kept ask's link when the post no longer explains its task", async () => {
  const { chat, draw } = await setup(true);
  expect(document.querySelector(".filed .filed-post-link")).not.toBeNull();
  chat.threads.set("p", chat.threads.get("p")!.map(e => e.type === "posted" && e.id === "follow"
    ? { ...e, text: "A routine update without a task reference." } : e));
  draw();
  expect(document.querySelector(".filed .bead-pill")).not.toBeNull();
  expect(document.querySelector(".filed .filed-post-link")).toBeNull();
});
