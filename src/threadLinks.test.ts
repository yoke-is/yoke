// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatEvent } from "./thread";
import { encodeReply } from "./replyLogic";

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = vi.hoisted(() => ({
  call: vi.fn(),
  render: vi.fn(), setView: vi.fn(), setMode: vi.fn(), showNotice: vi.fn(), refreshProject: vi.fn(),
  initBeads: vi.fn(), select: vi.fn(), statusWriter: vi.fn(), inboxShown: () => true,
  state: { role: "host", projects: [] as unknown[], selected: "other", status: new Map(), beads: new Map(), rooms: new Map(), joined: [], mode: { kind: "view" } },
}));
vi.mock("./app", () => app);

const sent = (id: string, at: number, text: string, to?: string): ChatEvent => ({
  type: "sent", id, at, text, to: "p", label: "Concierge",
  ...(to ? { context: encodeReply({ id: to, source: `reply|${to}|${to}.md`, from: "Concierge", text: "Pea." }) } : {}),
} as ChatEvent);
const answer = (id: string, at: number, text: string): ChatEvent => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
const target = { kind: "message", id: "thread-a" };
let followed: unknown[] = [];
let refuse = false;
let stands = "current";
const sends = () => app.call.mock.calls.filter(([cmd]) => cmd === "item_share_update").map(([, args]) => args as { id: string; target: unknown; text: string; title: string });

beforeEach(() => {
  followed = [["p", target]];
  refuse = false;
  stands = "current";
  app.state.projects = [project];
  app.call.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === "item_shares_followed") return followed;
    if (cmd === "item_share_update" && refuse) throw new Error("away");
    if (cmd === "thread_rename") return { view: { channels: [{ id: "general", name: "General", at: 0 }], placed: {}, threads: { a: "Summer menu" } } };
    return cmd === "item_share_update" ? stands : null;
  });
});

it("sends a linked thread again once a reply comes, whichever project is on screen", async () => {
  const { chat } = await import("./chat");
  const { refreshThreadLinks } = await import("./threadLinks");
  const events = [sent("a", 1, "Which soup?"), answer("a", 2, "Pea."), sent("z", 3, "Something else")];
  chat.threads.set("p", events);
  await refreshThreadLinks();
  await refreshThreadLinks();
  expect(sends()).toHaveLength(1);
  expect(sends()[0]).toMatchObject({ id: "p", target });

  // The reply, and one the host's iMessage started, which stays with them.
  chat.threads.set("p", [...events, sent("b", 4, "From when?", "a"), answer("b", 5, "April 10."),
    sent("own", 6, '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic', "a"), answer("own", 7, "Booked.")]);
  refuse = true;
  await refreshThreadLinks();
  refuse = false;
  await refreshThreadLinks();
  await refreshThreadLinks();
  expect(sends()).toHaveLength(3); // the failed one went again, then nothing more
  const { text } = sends()[2];
  for (const words of ["Which soup?", "Pea.", "From when?", "April 10."]) expect(text).toContain(words);
  expect(text).not.toMatch(/Something else|clinic|Booked/);
});

it("sends nothing for a project this Mac only joined, a chat not read yet or a thread that is gone", async () => {
  const { chat } = await import("./chat");
  const { refreshThreadLinks } = await import("./threadLinks");
  chat.threads.delete("p");
  await refreshThreadLinks();
  chat.threads.set("p", [sent("z", 1, "Something else")]);
  await refreshThreadLinks();
  app.state.projects = [];
  chat.threads.set("p", [sent("a", 1, "Which soup?")]);
  await refreshThreadLinks();
  expect(sends()).toEqual([]);
});

it("sends a thread again when its name or its people change, and until the Mac could take it", async () => {
  const { chat } = await import("./chat");
  const { renameThread } = await import("./components/channelsPanel");
  const { refreshThreadLinks } = await import("./threadLinks");
  chat.threads.set("p", [sent("a", 1, "Which soup?"), answer("a", 2, "Pea.")]);
  stands = "later";
  await refreshThreadLinks();
  stands = "current";
  await refreshThreadLinks();
  await refreshThreadLinks();
  expect(sends()).toHaveLength(2);
  await renameThread("p", "a", "Summer menu", "", false);
  await refreshThreadLinks();
  await refreshThreadLinks();
  expect(sends()).toHaveLength(3);
  expect(sends()[2].title).toContain("Summer menu");
  app.state.status.set("p", { agents: [{ name: "finch", role: "eng", state: "idle", backend: "codex" }] });
  await refreshThreadLinks();
  await refreshThreadLinks();
  app.state.status.clear();
  expect(sends()).toHaveLength(4);
});

it("keeps why a link takes in nothing more for its dialog, until it does again or is gone", async () => {
  const { chat } = await import("./chat");
  const { refreshThreadLinks } = await import("./threadLinks");
  const { threadLinkStopped } = await import("./threadLinkState");
  const pass = async (now: string) => {
    stands = now;
    chat.threads.set("p", [sent("a", 1, "Which soup?")]);
    await refreshThreadLinks();
    return threadLinkStopped("p", "thread-a").now();
  };
  expect(await pass("too_large")).toBe("too_large");
  expect(await pass("private")).toBe("private");
  expect(await pass("current")).toBeUndefined();
  await pass("private");
  followed = [];
  await refreshThreadLinks();
  expect(threadLinkStopped("p", "thread-a").now()).toBeUndefined();
});
