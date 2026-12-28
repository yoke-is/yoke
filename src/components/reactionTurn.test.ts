// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { encodeReply } from "../replyLogic";

const app = { call: vi.fn(async () => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const image = encodeReply({ id: "m1", source: "reply|m1|m1.md", from: "AD", text: "[Image 1: Option A]", image: 1 });
const message = encodeReply({ id: "m1", source: "reply|m1|m1.md", from: "AD", text: "Option A looks good" });
const asked = [
  { type: "sent", id: "m1", at: 1, text: "Show me the options", to: "p", label: "Concierge" },
  { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "![Option A](data:image/png;base64,iVBORw0KGgo=)" },
];

/** The message `r1` itself: whether it says it was taken back. */
async function taken(...events: unknown[]) {
  await view(...events);
  const { threadMessages } = await import("./chatView");
  const nodes = threadMessages(p as never, "m1")!.replies as HTMLElement[];
  return nodes.find((n) => n.dataset.msg === "r1")!.querySelector(".taken-back")?.textContent ?? null;
}

async function view(...events: unknown[]) {
  const { chat } = await import("../chat");
  const { threadMessages } = await import("./chatView");
  app.state.projects = [p];
  chat.beadIds.set("p", new Set(["yoke-7k2"]));
  chat.filedFor.set("p", new Map());
  chat.threads.set("p", [...asked, ...events] as never);
  const inThread = threadMessages(p as never, "m1")!.replies as HTMLElement[];
  const at = inThread.findIndex((n) => n.dataset.msg === "r1");
  expect(at).toBeGreaterThanOrEqual(0);
  const next = inThread.findIndex((n, i) => i > at && n.dataset.msg);
  return inThread.slice(at + 1, next < 0 ? undefined : next).map((n) => n.textContent).join(" | ");
}

describe("a reaction to an image is feedback, not a question", () => {
  it("shows no waiting line while it is fresh", async () => {
    expect(await view({ type: "sent", id: "r1", at: Date.now(), text: "👍", to: "p", label: "Concierge", context: image })).toBe("");
  });

  it("never says no answer came", async () => {
    expect(await view({ type: "sent", id: "r1", at: Date.now() - 11 * 60 * 1000, text: "👎", to: "p", label: "Concierge", context: image })).not.toContain("No answer");
  });

  it("says it was taken back once its sender takes it back, and nothing waits on that either", async () => {
    const at = Date.now();
    const up = { type: "sent", id: "r1", at, text: "👍", to: "p", label: "Concierge", context: image };
    const back = { ...up, id: "r2", text: "Took back my 👍" };
    expect([await taken(up), await view(up)]).toEqual([null, ""]);
    expect([await taken(up, back), await view(up, back)]).toEqual(["Taken back", ""]);
    const second = [{ ...up, id: "r0" }, { ...back, id: "r1" }];
    expect([await taken(...second), await view(...second)]).toEqual([null, ""]);
  });

  it("isn't marked Not filed yet once answered, nor is one taken back", async () => {
    // The mark comes after the agent's reply, so the whole thread is read.
    const answered = async (text: string) => {
      await view(
        { type: "sent", id: "r1", at: 3, text, to: "p", label: "Concierge", context: image },
        { type: "reply", id: "r1", at: 4, file: "r1.md", seq: null, is_final: true, text: "Noted, going with A." },
      );
      const { threadMessages } = await import("./chatView");
      return (threadMessages(p as never, "m1")!.replies as HTMLElement[]).map((n) => n.textContent).join(" | ");
    };
    for (const text of ["👍", "Took back my 👍"]) expect(await answered(text)).not.toContain("Not filed yet");
    expect(await answered("Make the header darker")).toContain("Not filed yet");
  });

  it("shows an answer the agent sends to it, and says when it was cancelled", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./threadTestHelpers");
    chat.threads.set("p", [...asked,
      { type: "sent", id: "r1", at: 3, text: "👍", to: "p", label: "Concierge", context: image },
      { type: "reply", id: "r1", at: 4, file: "r1.md", seq: null, is_final: true, text: "Noted, going with A." }] as never);
    expect(chatView(p as never).querySelector('[data-msg="r1#0"]')?.textContent).toContain("Noted, going with A.");
    expect(await view({ type: "sent", id: "r1", at: Date.now(), text: "👍", to: "p", label: "Concierge", context: image }, { type: "cancelled", id: "r1", at: Date.now() })).toBe("Cancelled");
  });

  it("still waits for an answer to a reply that only quotes a message", async () => {
    (await import("../chat")).chat.stillAsking.set("p", new Set());
    expect(await view({ type: "sent", id: "r1", at: Date.now(), text: "👍", to: "p", label: "Concierge", context: message })).toContain("Waiting for");
    expect(await view({ type: "sent", id: "r1", at: Date.now() - 11 * 60 * 1000, text: "👍", to: "p", label: "Concierge", context: message })).toContain("No answer");
  });

  it("still waits for words written about the image", async () => {
    expect(await view({ type: "sent", id: "r1", at: Date.now(), text: "Make the header taller", to: "p", label: "Concierge", context: image })).toContain("Waiting for");
  });
});
