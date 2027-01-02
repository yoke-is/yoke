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

const thumbs = (el: Element) => [...el.querySelectorAll('[data-msg="m1#0"] .response-thumb')].map((c) => `${c.textContent} ${c.getAttribute("aria-pressed")} ${c.getAttribute("aria-label")}`);
const press = (el: Element, kind: "up" | "down") => el.querySelector<HTMLButtonElement>(`[data-msg="m1#0"] .response-thumb.${kind}`)!.click();
const reacted = () => app.call.mock.calls.filter(([cmd]) => cmd === "chat_react").map(([, a]) => { const { emoji, on } = a as { emoji: string; on: boolean }; return `${emoji} ${on}`; });
const guestAt = (room: string, access: string, more: object = {}) => ({ room, member: "m1", name: "Sam", access, admitted: true, removed: false, outbox: [], ...more });
/** The project joined as Sam, at `access`, on a Mac that hosts others. */
const asGuest = (access: string, more: object = {}) => Object.assign(app.state, { joined: [guestAt("p", access, more)] });
const chips = (el: Element | null | undefined) => [...(el?.querySelectorAll(".reaction-chip") ?? [])].map((c) => `${c.textContent} ${c.getAttribute("aria-pressed")} ${c.getAttribute("title")}`);

describe("reactions in the chat", () => {
  beforeEach(() => {
    app.call.mockClear();
    Object.assign(app.state, { role: "host", joined: [] });
    document.querySelectorAll(".toast").forEach((t) => t.remove());
  });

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
    expect(thumbs(el)).toEqual(["2 true Approve. 👍 from atlas and You", " false Reject"]);
    // Counted once: the thumb carries it, so no chip repeats it.
    expect(chips(el.querySelector('[data-msg="m1#0"]'))).toEqual([]);
    // No reaction became a message or reply of its own.
    expect(el.querySelectorAll(".msg[data-msg]")).toHaveLength(2);
  });

  it("takes back the viewer's reaction from its thumb, and adds one from the picker", async () => {
    app.call.mockImplementation(async (cmd: unknown) => (cmd === "chat_react" ? { type: "reaction", id: "x9", at: 9, target: "reply|m1|m1.md", emoji: "👍", on: false } : []));
    const el = await view();
    el.querySelector<HTMLButtonElement>('[data-msg="m1#0"] .response-thumb.up')!.click();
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
    el.querySelector<HTMLButtonElement>('[data-msg="m1#0"] .response-thumb.up')!.click();
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toBe("Couldn't save your reaction: something went wrong. Try again, and use Report a problem if it keeps happening."));
    expect(chat.sendError.get("p")).toBe("couldn't send: offline");
  });

  it("swaps Approve for Reject, so one person's marks never say both", async () => {
    app.call.mockImplementation(async (cmd: unknown, a: unknown) => (cmd === "chat_react" ? { ...(a as object), type: "reaction", id: `n${Math.random()}`, at: 9 } : []));
    const el = await view();
    press(el, "down");
    await vi.waitFor(() => expect(reacted()).toEqual(["👎 true", "👍 false"]));
    const { chat } = await import("../chat");
    await vi.waitFor(() => expect(chat.threads.get("p")).toHaveLength(base.length + 2));
    expect(thumbs(await view(chat.threads.get("p")))).toEqual(["1 false Approve. 👍 from atlas", "1 true Reject. 👎 from You"]);
  });

  it("keeps the first mark when the new one can't be saved", async () => {
    app.call.mockImplementation(async (cmd: unknown) => { if (cmd === "chat_react") throw { kind: "store", message: "no" }; return []; });
    press(await view(), "down");
    await vi.waitFor(() => expect(document.querySelector(".toast")?.textContent).toContain("Couldn't save your reaction"));
    await new Promise((r) => setTimeout(r));
    expect(reacted()).toEqual(["👎 true"]);
  });

  it("ignores another press on a response while one is being saved, and takes one after", async () => {
    let done!: (e: unknown) => void;
    app.call.mockImplementation((cmd: unknown) => (cmd === "chat_react" ? new Promise((r) => { done = r; }) : Promise.resolve([])));
    const el = await view();
    press(el, "up");
    press(el, "up");
    press(el, "down");
    expect(reacted()).toEqual(["👍 false"]);
    done({ type: "reaction", id: "x9", at: 9, target: "reply|m1|m1.md", emoji: "👍", on: false });
    await new Promise((r) => setTimeout(r));
    press(await view(), "up");
    expect(reacted()).toHaveLength(2);
    done({ type: "reaction", id: "x10", at: 10, target: "reply|m1|m1.md", emoji: "👍", on: false });
    await new Promise((r) => setTimeout(r));
  });

  it("says on a response that asks something that a thumb doesn't answer it, and sends nothing but the mark", async () => {
    app.call.mockImplementation(async (cmd: unknown, a: unknown) => (cmd === "chat_react" ? { type: "reaction", id: "x9", at: 9, ...(a as object) } : []));
    const asks = [base[0], { ...base[1], text: "<!-- yoke:needs-answer -->\nMerge it to production?" }];
    const el = await view(asks);
    expect(thumbs(el)).toEqual([" false Approve (marks this response only, doesn't answer it)", " false Reject (marks this response only, doesn't answer it)"]);
    app.call.mockClear();
    press(el, "up");
    await new Promise((r) => setTimeout(r));
    expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["chat_react"]);
  });

  it("lets an invited Owner, Team lead or Collaborator react, and shows a Viewer the marks alone", async () => {
    for (const access of ["owner", "lead", "collaborator"]) {
      asGuest(access);
      const el = await view();
      expect(thumbs(el), access).toEqual(["2 false Approve. 👍 from atlas and Owner", " false Reject"]);
      expect(el.querySelector('[data-msg="m1#0"] .reaction-add'), access).not.toBeNull();
    }
    for (const [access, more] of [["viewer", {}], ["collaborator", { admitted: false }], ["collaborator", { server: { people: [] } }]] as const) {
      asGuest(access, more);
      const el = await view();
      expect(thumbs(el), access).toEqual([]);
      expect(el.querySelector(".reaction-add"), access).toBeNull();
      expect(chips(el.querySelector('[data-msg="m1#0"]')), access).toEqual(["👍2 false 👍 from atlas and Owner"]);
    }
  });

  it("goes by the role in this project, not in another one joined too", async () => {
    for (const [here, there, shown] of [["viewer", "collaborator", 0], ["collaborator", "viewer", 2]] as const) {
      Object.assign(app.state, { joined: [guestAt("q", there), guestAt("p", here)] });
      expect(thumbs(await view()), here).toHaveLength(shown);
    }
  });

  it("leaves 👍 and 👎 to the thumbs on a response, and keeps the whole picker on a progress update", async () => {
    const offered = (el: Element) => {
      const menu = el.querySelector<HTMLDetailsElement>('[data-msg="m1#0"] .reaction-add')!;
      menu.open = true;
      menu.dispatchEvent(new Event("toggle"));
      return [...menu.querySelectorAll(".reaction-pick")].map((b) => b.textContent);
    };
    expect(offered(await view())).toEqual(["✅", "👀", "❤️", "🎉"]);
    const el = await view([base[0], { ...base[1], file: "m1.1.md", seq: 1, is_final: false }]);
    expect(thumbs(el)).toEqual([]);
    expect(offered(el)).toEqual(["👍", "👎", "✅", "👀", "❤️", "🎉"]);
  });

  it("offers no picker on the viewer's own message", async () => {
    const el = await view();
    expect(el.querySelector('[data-msg="m1"] .reaction-add')).toBeNull();
  });
});
