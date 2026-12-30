// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const MINUTES = 60_000;
/** The host's message `m1` to Dana, as the backend saves one that names only people. */
const toDana = (ago = 0, more = {}) => ({ type: "sent", id: "m1", at: Date.now() - ago, text: "@Dana can you look at the new header before we ship it today", to: "p", label: "Concierge", unwatched: true, ...more });
const answer = { type: "reply", id: "m1", at: Date.now(), file: "m1.md", seq: null, is_final: true, text: "I can help too." };

async function view(...events: unknown[]) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [p];
  chat.beadIds.set("p", new Set(["yoke-7k2"]));
  // Yoke has looked, and asks for no answer on its own.
  chat.stillAsking.set("p", new Set());
  chat.threads.set("p", events as never);
  return chatView(p as never);
}
/** Cancel or Delete in the message's menu, opened, on a Mac that joined the project as Lee, or with no
 *  `room` on its owner's; null when neither is offered. */
async function menu(room: object | null, ...events: unknown[]) {
  if (room) Object.assign(app.state, { joined: [{ room: "p", member: "g", name: "Lee", admitted: true, removed: false, access: "collaborator", outbox: [], ...room }] });
  try {
    const details = (await view(...events)).querySelector<HTMLDetailsElement>('[data-msg="m1"] details.msg-menu')!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    const cancel = details.querySelector<HTMLButtonElement>("button.delete-message");
    return cancel && !cancel.hidden ? cancel : null;
  } finally {
    Object.assign(app.state, { joined: undefined });
  }
}
async function under(...events: unknown[]) {
  const after: string[] = [];
  for (let n = (await view(...events)).querySelector('[data-msg="m1"]')!.nextElementSibling; n && !n.hasAttribute("data-msg"); n = n.nextElementSibling) after.push(n.textContent ?? "");
  return after.join(" | ");
}

describe("a message to people waits on no agent", () => {
  beforeAll(async () => { await import("./threadTestHelpers"); }, 60_000);
  it("shows no wait, fresh or old", async () => {
    expect(await under(toDana())).toBe("");
    expect(await under(toDana(11 * MINUTES))).toBe("");
  });

  it("shows no wait while Yoke is still telling the Concierge, nor once it couldn't", async () => {
    for (const [state, line] of [["saved", "Sending to"], ["refused", "Not sent to"]]) {
      const told = { type: "delivery", id: "m1", at: Date.now(), attempt: 1, state };
      expect(await under(toDana(), told)).toBe("");
      expect(await under(toDana(0, { unwatched: undefined }), told)).toContain(line);
    }
  });

  it("shows no wait on an invited person's message", async () => {
    expect(await under(toDana(0, { author: { id: "g", name: "Lee", role: "guest" } }))).toBe("");
  });

  it("shows what the Concierge says to it, and never calls it unfiled", async () => {
    expect((await view(toDana(), answer)).textContent).toContain("I can help too.");
    expect(await under(toDana(), answer)).not.toContain("Not filed yet");
  });

  it("says when it was cancelled", async () => {
    expect(await under(toDana(), { type: "cancelled", id: "m1", at: Date.now() })).toBe("Cancelled");
  });

  it("lets the project's owner cancel it once an agent has started on it, when Delete is gone", async () => {
    const started = { ...answer, is_final: false };
    expect((await menu(null, toDana()))?.textContent).toBe("Delete");
    expect((await menu(null, toDana(), started))?.textContent).toBe("Cancel this message");
    expect(await menu(null, toDana(), answer)).toBeNull();
  });
  it("lets the invited person who sent it take it back, until an agent answers", async () => {
    const mine = toDana(0, { author: { id: "g", name: "Lee", role: "guest" } });
    const cancel = await menu({}, mine);
    expect(cancel?.textContent).toBe("Cancel this message");
    expect(await menu({}, mine, answer)).toBeNull();
    expect(await menu({}, mine, { type: "cancelled", id: "m1", at: Date.now() })).toBeNull();
    expect(await menu({ access: "viewer" }, mine)).toBeNull();
    // Another person's, and one whose wait already offers it.
    expect(await menu({}, toDana(0, { author: { id: "x", name: "Ana", role: "guest" } }))).toBeNull();
    expect(await menu({}, { ...mine, unwatched: undefined })).toBeNull();
  });

  it("offers no Cancel on one no agent was given, and shows nothing under it", async () => {
    const mine = toDana(0, { author: { id: "g", name: "Lee", role: "guest" }, label: "" });
    expect(await menu({}, mine)).toBeNull();
    expect(await under(mine)).toBe("");
  });

  it("names no agent, and offers no cancel, on one kept in a project without agents", async () => {
    const kept = (more = {}) => toDana(0, { label: "", ...more });
    expect((await menu(null, kept()))?.title).toBe("Deletes this message for everyone in the project.");
    expect(await menu({}, kept({ author: { id: "g", name: "Lee", role: "guest" } }))).toBeNull();
    expect((await menu(null, toDana()))?.title).toContain("stops the agent answering it");
  });

  it("still waits on the Concierge for one that is to it", async () => {
    expect(await under(toDana(0, { unwatched: undefined }))).toContain("Waiting for");
    expect(await under(toDana(11 * MINUTES, { unwatched: undefined }))).toContain("No answer");
  });

  it("still waits on Yoke's own setup message", async () => {
    expect(await under(toDana(0, { text: "Keep improving is now on." }))).toContain("Waiting for");
  });
});
