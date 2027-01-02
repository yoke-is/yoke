// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async (..._: unknown[]): Promise<unknown> => []), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const atlas = { name: "atlas", role: "agent" };
const base = [
  { type: "sent", id: "m1", at: 1, text: "Merge it once CI is green", to: "p", label: "Concierge" },
  { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Merged." },
  { type: "reaction", id: "x1", at: 3, target: "message|m1", emoji: "✅", on: true, author: atlas },
  { type: "reaction", id: "x2", at: 4, target: "reply|m1|m1.md", emoji: "👍", on: true, author: atlas },
  { type: "reaction", id: "x3", at: 5, target: "reply|m1|m1.md", emoji: "👍", on: true },
];

async function view(events: unknown[] = base) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [p];
  chat.threads.set("p", events as never);
  return chatView(p as never);
}

const chips = (el: Element | null | undefined) => [...(el?.querySelectorAll(".reaction-chip") ?? [])].map((c) => `${c.textContent} ${c.getAttribute("aria-pressed")} ${c.getAttribute("title")}`);

describe("reactions in the chat", () => {
  beforeEach(() => app.call.mockClear());

  it("a press on an emoji doesn't take focus from the picker, which would close it before the click", async () => {
    const sam = { id: "u1", name: "Sam", role: "guest" };
    app.call.mockImplementation(async (cmd: unknown) => { if (cmd === "chat_react") throw { kind: "store", message: "settings: No space left on device (os error 28)" }; return []; });
    document.querySelector(".toast")?.remove();
    const el = await view([{ ...base[0], author: sam }]);
    const picker = el.querySelector<HTMLDetailsElement>('[data-msg="m1"] .reaction-add')!;
    picker.open = true;
    picker.dispatchEvent(new Event("toggle"));
    const press = (on: Element) => on.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const thumb = picker.querySelector<HTMLButtonElement>('.reaction-pick[aria-label="React 👍"]')!;
    expect(press(thumb)).toBe(false);
    expect(press(picker.querySelector("summary")!)).toBe(true);
    thumb.click();
    expect(app.call).toHaveBeenCalledWith("chat_react", { id: "p", target: "message|m1", emoji: "👍", on: true });
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain("Couldn't save your reaction"));
  });

  it("shows an agent's reaction on the person's message and on its reply, without a turn of their own", async () => {
    const el = await view();
    expect(chips(el.querySelector('[data-msg="m1"]'))).toEqual(["✅1 false ✅ from atlas"]);
    expect(chips(el.querySelector('[data-msg="m1#0"]'))).toEqual(["👍2 true 👍 from atlas and You"]);
    // No reaction became a message or reply of its own.
    expect(el.querySelectorAll(".msg[data-msg]")).toHaveLength(2);
  });

  it("takes back the viewer's reaction from its chip, and adds one from the picker", async () => {
    app.call.mockImplementation(async (cmd: unknown) => (cmd === "chat_react" ? { type: "reaction", id: "x9", at: 9, target: "reply|m1|m1.md", emoji: "👍", on: false } : []));
    const el = await view();
    el.querySelector<HTMLButtonElement>('[data-msg="m1#0"] .reaction-chip')!.click();
    expect(app.call).toHaveBeenCalledWith("chat_react", { id: "p", target: "reply|m1|m1.md", emoji: "👍", on: false });
    const picker = el.querySelector<HTMLDetailsElement>('[data-msg="m1#0"] .reaction-add')!;
    expect(picker.querySelector("summary")?.getAttribute("aria-label")).toBe("Add reaction");
    picker.open = true;
    picker.dispatchEvent(new Event("toggle"));
    picker.querySelector<HTMLButtonElement>('.reaction-pick[aria-label="React 🎉"]')!.click();
    expect(app.call).toHaveBeenCalledWith("chat_react", { id: "p", target: "reply|m1|m1.md", emoji: "🎉", on: true });
  });

  it("says in a toast when a reaction couldn't be saved, leaving a failed send's error", async () => {
    app.call.mockImplementation(async (cmd: unknown) => { if (cmd === "chat_react") throw { kind: "store", message: "settings: No space left on device (os error 28)" }; return []; });
    const { chat } = await import("../chat");
    const el = await view();
    chat.sendError.set("p", "couldn't send: offline");
    el.querySelector<HTMLButtonElement>('[data-msg="m1#0"] .reaction-chip')!.click();
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe("Couldn't save your reaction: something went wrong. Try again, and use Report a problem if it keeps happening."));
    expect(chat.sendError.get("p")).toBe("couldn't send: offline");
  });

  it("offers no picker on the viewer's own message", async () => {
    const el = await view();
    expect(el.querySelector('[data-msg="m1"] .reaction-add')).toBeNull();
  });
});
