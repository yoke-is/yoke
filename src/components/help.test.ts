// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const preview = { version: "0.1.3", os: "macos 15.1 aarch64", diagnostics: "Yoke 0.1.3\nmacos 15.1 aarch64\n\nRecent log (1 lines, secrets removed):\nyoke: token «redacted»" };
/** Whether yoke.is had no room for the ticket's diagnostics. */
let dropped = false;
const LINK = "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef";
/** As help-tickets.json on this Mac; `keeps` false when it can't be written. */
let kept: Record<string, string[]> = {};
let keeps = true;
let unreadable = false;
let slow: Promise<void> | null = null;
const call = vi.fn(async (cmd: string, _a?: unknown): Promise<unknown> => {
  if (cmd === "report_preview") return preview;
  if (cmd === "report_send") {
    const { help } = _a as { help?: string };
    if (help && keeps) kept[help] = [...(kept[help] ?? []), LINK];
    return { url: LINK, diagnostics_dropped: dropped };
  }
  if (cmd === "help_tickets") {
    if (unreadable) throw { kind: "unreadable", message: "bad file" };
    const all = structuredClone(kept);
    if (slow) await slow;
    return all;
  }
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: 1, text: (_a as { text: string }).text, to: "p", label: "Concierge" };
  // Its answer never comes: the exchange is recorded as it goes.
  if (cmd === "bot_send") return new Promise(() => {});
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  selectedProject: () => app.state.projects.find((x) => x.id === app.state.selected),
  state: { joined: [] as object[], role: "host", projects: [] as (typeof p)[], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), clear: () => store.clear() });

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const sous = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }] };
const recorded = () => call.mock.calls.filter(([c]) => c === "chat_record").map(([, a]) => (a as { event: { role: string; from: string; text: string } }).event);
const TICKET_REPLY = "Yoke can't reach the kitchen; that's a bug on our side.\n\n<!-- yoke:ticket\nsubject: Kitchen unreachable after update\nsummary: After updating to 0.1.3 the project shows offline.\nRestarting didn't help.\n-->\n";

async function load() {
  const chat = await import("../chat");
  const view = await import("./chatView");
  const version = await import("./versionLabel");
  const report = await import("./reportProblem");
  const draw = () => view.chatView(p as never);
  return { ...chat, draw, version, report };
}

const asked = [
  { type: "sent" as const, id: "m1", at: 1, text: "@help my project says offline", to: "p", label: "Concierge" },
  { type: "reply" as const, id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: TICKET_REPLY },
];

/** Press File on the card, and the chat once the ticket's link shows. */
async function fileIt(m: Awaited<ReturnType<typeof withTicket>>): Promise<HTMLElement> {
  const card = m.el().querySelector(".help-card")!;
  card.querySelector<HTMLInputElement>("input[name=email]")!.value = "pat@example.com";
  [...card.querySelectorAll("button")].find((b) => b.textContent === "File")!.click();
  await vi.waitFor(() => expect(recorded()).toHaveLength(1));
  await vi.waitFor(() => expect(m.el().querySelector(".help-ticket")).not.toBeNull());
  return m.el();
}

/** A thread where the user asked Help and the Concierge's reply ended with a ticket block. */
async function withTicket() {
  const m = await load();
  m.chat.threads.set("p", [...asked]);
  m.draw();
  await vi.waitFor(() => expect(m.draw().querySelector(".help-card pre")!.textContent).toBe(preview.diagnostics));
  return { ...m, el: m.draw };
}

describe("@help in chat", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    dropped = false;
    store.clear();
    kept = {};
    keeps = true;
    unreadable = false;
    slow = null;
    app.state.joined = [];
    app.state.role = "host";
    app.state.projects = [p];
    app.state.selected = "p";
    app.state.status = new Map([["p", sous]]);
  });

  it("the sidebar's Help posts @help as the user and Help answers 'How can I help?'", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    const { openHelp } = await import("./helpCard");
    openHelp();
    await vi.waitFor(() => expect(recorded()).toHaveLength(2));
    expect(recorded().map((e) => [e.role, e.from, e.text])).toEqual([["me", "me", "@help"], ["bot", "Help", "How can I help?"]]);
    const el = m.draw();
    const help = [...el.querySelectorAll(".msg")].at(-1)!;
    expect(help.querySelector(".who > b")!.textContent).toBe("Help");
    expect(help.querySelector(".who > .msg-face svg")).not.toBeNull();
    expect(help.textContent).not.toContain("via Plow");
    expect(help.textContent).not.toContain("another project");
    expect(help.classList.contains("other")).toBe(false);
    expect(m.report.reportModal()).toBeNull();
  });

  it("the greeting offers the chat box and no button whose piece isn't ready", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    await m.sendMessage(p as never, "@help");
    const offers = m.draw().querySelector(".help-offers")!;
    expect(offers.textContent).toBe("Try:Asking me anything in the chat box below");
    expect(offers.querySelector("button")).toBeNull();
  });

  it("each ready offer's button opens its piece in this project with the box's first words", async () => {
    const m = await load();
    const help = await import("../help");
    const opened: [string, string, string][] = [];
    for (const key of ["dm", "ticket", "logs"] as const) help.provideHelpOffer(key, (q, prefill) => opened.push([key, q.id, prefill]));
    m.chat.threads.set("p", []);
    await m.sendMessage(p as never, "@help");
    const offers = m.draw().querySelector(".help-offers")!;
    expect([...offers.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Asking me anything in the chat box below",
      "Send a DM (bugs, feature requests, feedback, kudos) to @DROdio, the founder of Yoke Send DM",
      "Create a support ticket Create ticket",
      "Copy Yoke logs to clipboard (great for troubleshooting with Claude Code or Codex) Copy Logs",
    ]);
    expect(offers.querySelector('[data-offer="dm"] .person-mention')!.textContent).toBe("@DROdio");
    expect(offers.querySelector('[data-offer="dm"] .person-mention .mention-at')!.textContent).toBe("@");
    for (const b of offers.querySelectorAll<HTMLButtonElement>("button.help-offer")) b.click();
    expect(opened).toEqual([
      ["dm", "p", "Hey @DROdio, I wanted to share this with you..."],
      ["ticket", "p", "I need support for..."],
      ["logs", "p", ""],
    ]);
    // Nothing went to the main chat: no message sent, nothing new recorded.
    expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
    expect(recorded()).toHaveLength(2);
    help.provideHelpOffer("ticket", null);
    expect([...m.draw().querySelectorAll(".help-offers button")].map((b) => b.textContent)).toEqual(["Send DM", "Copy Logs"]);
  });

  it("only Help's greeting carries the offers, not its other lines", async () => {
    const m = await load();
    m.chat.threads.set("p", [
      { type: "bot", id: "h1", at: 1, alias: "help", role: "me", from: "me", text: "@help" },
      { type: "bot", id: "h1", at: 2, alias: "help", role: "bot", from: "Help", text: "Filed. Your ticket is at https://yoke.is/support/t/#abc." },
    ] as never);
    expect(m.draw().querySelector(".help-offers")).toBeNull();
  });

  it("Help brings the chat into view from the board or a form", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    const { openHelp } = await import("./helpCard");
    openHelp();
    expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
    expect(app.setView).toHaveBeenCalledWith("chat");
  });

  it("only the message right after Help's greeting goes to Help unasked; after Help answers, the Concierge gets the next", async () => {
    const m = await load();
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "@help my project says offline", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Restart the kitchen from Settings." },
    ]);
    await m.sendMessage(p as never, "add a retry to the sync");
    expect(call).toHaveBeenCalledWith("chat_send", { id: "p", to: "p", text: "add a retry to the sync" });
  });

  it("typing @help by hand does the same, and what the user says next goes to Help", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    expect(await m.sendMessage(p as never, "@help")).toBe(true);
    expect(recorded().map((e) => e.text)).toEqual(["@help", "How can I help?"]);
    expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
    await m.sendMessage(p as never, "my project says offline");
    expect(call).toHaveBeenCalledWith("chat_send", { id: "p", to: "p", text: "@help my project says offline" });
  });

  it("records Help's and a Plow agent's exchanges under an id a message link takes", async () => {
    // `message_url` in src-tauri/src/shared_item_link.rs, which an Away text's link comes from.
    const LINKED = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
    const m = await load();
    m.chat.threads.set("p", []);
    await m.sendMessage(p as never, "@help");
    m.chat.bots = { aliases: { grok: "cht_1" }, plow_home: null };
    expect(await m.sendMessage(p as never, "@grok is it up?")).toBe(true);
    const events = recorded() as unknown as { id: string; alias: string; role: string }[];
    expect(events.slice(0, 3).map((e) => [e.alias, e.role])).toEqual([["help", "me"], ["help", "bot"], ["grok", "me"]]);
    for (const e of events) expect(e.id).toMatch(LINKED);
    expect(events[0].id).not.toBe(events[2].id);
  });

  it("with no Concierge running, Help opens 'Report a problem' instead", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    app.state.status = new Map();
    await m.startHelp(p as never);
    expect(m.report.reportModal()).not.toBeNull();
    expect(recorded()).toEqual([]);
  });

  it("a guest gets the dialog too", async () => {
    const m = await load();
    app.state.role = "guest";
    expect(await m.sendMessage(p as never, "@help")).toBe(true);
    expect(m.report.reportModal()).not.toBeNull();
  });

  it("a guest's Help offers Send DM to the people in the project, when there is someone to write to", async () => {
    const m = await load();
    const help = await import("../help");
    app.state.role = "guest";
    const send = vi.fn();
    const find = vi.fn((_q: unknown): (() => void) | null => send);
    help.provideGuestDm(find);
    await m.sendMessage(p as never, "@help");
    const line = m.report.reportModal()!.querySelector<HTMLElement>(".report-dm")!;
    expect(line.textContent).toBe("Send a DM to someone in this project Send DM");
    // A report being written isn't thrown away by leaving for a message.
    const message = m.report.reportModal()!.querySelector<HTMLTextAreaElement>("[name=message]")!;
    for (const [words, hidden] of [["It broke", true], ["", false]] as const) {
      message.value = words;
      message.dispatchEvent(new Event("input", { bubbles: true }));
      expect(line.hidden).toBe(hidden);
    }
    line.querySelector("button")!.click();
    expect(find).toHaveBeenCalledWith(p);
    expect(send).toHaveBeenCalledTimes(1);
    expect(m.report.reportModal()).toBeNull();
    find.mockReturnValue(null);
    await m.sendMessage(p as never, "@help");
    expect(m.report.reportModal()!.querySelector(".report-dm")).toBeNull();
  });

  it("a greeting the host asked for offers a guest the project's people, never the founder", async () => {
    await load();
    const help = await import("../help");
    const [founder, send] = [vi.fn(), vi.fn()];
    help.provideHelpOffer("dm", founder);
    help.provideGuestDm(() => send);
    app.state.role = "guest";
    const { helpOffers } = await import("./helpCard");
    const dm = helpOffers(p as never).querySelector('[data-offer="dm"]')!;
    expect(dm.textContent).toBe("Send a DM to someone in this project Send DM");
    dm.querySelector("button")!.click();
    expect([founder.mock.calls.length, send.mock.calls.length]).toEqual([0, 1]);
    help.provideGuestDm(() => null);
    expect(helpOffers(p as never).querySelector('[data-offer="dm"]')).toBeNull();
  });

  it("hides the ticket block and shows a card with the summary and the exact diagnostics", async () => {
    const { el } = await withTicket();
    const shown = el();
    expect(shown.textContent).not.toContain("yoke:ticket");
    expect(shown.textContent).toContain("Yoke can't reach the kitchen");
    const card = shown.querySelector(".help-card")!;
    expect(card.querySelector("h3")!.textContent).toBe("File this ticket?");
    expect(card.textContent).toContain("Kitchen unreachable after update");
    expect(card.querySelector(".summary")!.textContent).toBe("After updating to 0.1.3 the project shows offline.\nRestarting didn't help.");
    expect(card.querySelector<HTMLInputElement>("input[name=include]")!.checked).toBe(true);
  });

  it("File sends what the preview showed, then the card gives way to the ticket's link", async () => {
    const m = await withTicket();
    const after = await fileIt(m);
    const sent = call.mock.calls.find(([c]) => c === "report_send")![1];
    expect(sent).toEqual({
      report: { email: "pat@example.com", subject: "Kitchen unreachable after update", message: "After updating to 0.1.3 the project shows offline.\nRestarting didn't help.", diagnostics: preview.diagnostics },
      help: "m1",
    });
    expect(recorded()[0]).toMatchObject({ from: "Help", text: expect.stringMatching(/^Filed\./) });
    expect(store.get("yoke.report.email")).toBe("pat@example.com");
    expect(after.querySelector(".help-card")).toBeNull();
    expect(after.querySelector(".help-ticket a")!.getAttribute("data-href")).toBe(LINK);
  });

  it("what filing adds to the chat holds no ticket link, and the person who filed still has it after a restart", async () => {
    await fileIt(await withTicket());
    const thread = recorded();
    expect(JSON.stringify(thread)).not.toContain("support/t/");
    vi.resetModules();
    const m = await load();
    m.chat.threads.set("p", [...asked, ...thread] as never);
    m.draw();
    await vi.waitFor(() => expect(m.draw().querySelector(".help-ticket a")?.getAttribute("data-href")).toBe(LINK));
    // Another person in the project sees that it was filed, and no link.
    app.state.joined = [{ room: "p", member: "sam", name: "Sam", access: "viewer", admitted: true, outbox: [] }];
    const theirs = m.draw();
    expect(theirs.textContent).toContain("Filed.");
    expect(theirs.querySelector(".help-ticket")).toBeNull();
  });

  it("under a line whose link an update moved out of the chat, the person who filed still opens the ticket", async () => {
    kept = { m1: [LINK] };
    const m = await load();
    m.chat.threads.set("p", [...asked, m.helpLine("m1", "Filed. Your ticket is at a private link. The Yoke team replies by email and on that page.")]);
    await vi.waitFor(() => expect(m.draw().querySelector(".help-ticket a")?.getAttribute("data-href")).toBe(LINK));
    expect(m.draw().querySelector(".help-card")).toBeNull();
  });

  it("says so when the link couldn't be saved, or the saved ones can't be read", async () => {
    keeps = false;
    const after = await fileIt(await withTicket());
    expect(after.querySelector(".help-ticket a")!.getAttribute("data-href")).toBe(LINK);
    expect(after.querySelector(".help-ticket")!.textContent).toContain("couldn't save this link");
    const thread = recorded();
    for (const [broken, says] of [[false, "doesn't have this ticket's link"], [true, "couldn't read"]] as const) {
      vi.resetModules();
      unreadable = broken;
      const m = await load();
      m.chat.threads.set("p", [...asked, ...thread] as never);
      m.draw();
      await vi.waitFor(() => expect(m.draw().querySelector(".help-ticket")?.textContent).toContain(says));
    }
  });

  it("a link that couldn't be saved stays when another ticket is filed", async () => {
    keeps = false;
    const m = await withTicket();
    await fileIt(m);
    m.chat.threads.set("p", [...m.chat.threads.get("p")!, ...asked.map((e) => ({ ...e, id: "m2", at: e.at + 10 }))] as never);
    m.draw();
    await vi.waitFor(() => expect(m.draw().querySelector(".help-card pre")!.textContent).toBe(preview.diagnostics));
    const card = m.draw().querySelector(".help-card")!;
    [...card.querySelectorAll("button")].find((b) => b.textContent === "File")!.click();
    await vi.waitFor(() => expect(recorded()).toHaveLength(2));
    await vi.waitFor(() => expect(m.draw().querySelectorAll(".help-ticket a")).toHaveLength(2));
  });

  describe("two tickets filed within moments", () => {
    /** The first ticket's message and a second one, each with its card. */
    async function twoCards() {
      const m = await withTicket();
      m.chat.threads.set("p", [...asked, ...asked.map((e) => ({ ...e, id: "m2", at: e.at + 10 }))] as never);
      m.draw();
      await vi.waitFor(() => expect([...m.draw().querySelectorAll(".help-card pre")].map((x) => x.textContent)).toEqual([preview.diagnostics, preview.diagnostics]));
      return m;
    }
    const reads = () => call.mock.calls.filter(([c]) => c === "help_tickets").length;
    const pressFile = (el: Element) => [...el.querySelectorAll(".help-card button")].find((b) => b.textContent === "File" && !(b as HTMLButtonElement).disabled) as HTMLButtonElement;
    const under = (el: Element, id: string) => el.querySelector(`.help-ticket[data-ticket="${id}"]`);
    const SAVED = "Open your ticket. Only you see this link here. Anyone you give it to can read the ticket and answer as you.";

    it("each shows its link once, as saved, though the second's read began before the first's ended", async () => {
      const m = await twoCards();
      const before = reads();
      let first!: () => void, second!: () => void;
      slow = new Promise<void>((r) => (first = r));
      pressFile(m.draw()).click();
      await vi.waitFor(() => expect(reads()).toBe(before + 1));
      slow = new Promise<void>((r) => (second = r));
      pressFile(m.draw()).click();
      await vi.waitFor(() => expect(reads()).toBe(before + 2));
      slow = null;
      first();
      await vi.waitFor(() => expect(under(m.draw(), "m1")?.textContent).toBe(SAVED));
      second();
      await vi.waitFor(() => expect(under(m.draw(), "m2")?.textContent).toBe(SAVED));
      expect(under(m.draw(), "m1")!.textContent).toBe(SAVED);
    });

    it("a link whose own read failed shows once when a later read has it", async () => {
      const m = await twoCards();
      unreadable = true;
      pressFile(m.draw()).click();
      await vi.waitFor(() => expect(under(m.draw(), "m1")?.textContent).toContain("couldn't save this link"));
      unreadable = false;
      pressFile(m.draw()).click();
      await vi.waitFor(() => expect(under(m.draw(), "m2")?.textContent).toBe(SAVED));
      expect(under(m.draw(), "m1")!.textContent).toBe(SAVED);
    });
  });

  it("the link is found again though Help's line about it wasn't saved", async () => {
    await fileIt(await withTicket());
    vi.resetModules();
    const m = await load();
    m.chat.threads.set("p", [...asked]);
    m.draw();
    await vi.waitFor(() => expect(m.draw().querySelector(".help-ticket a")?.getAttribute("data-href")).toBe(LINK));
    // It is filed: nothing offers to file it again.
    expect(m.draw().querySelector(".help-card")).toBeNull();
  });

  it("a slow first read of the saved links doesn't hide one filed meanwhile", async () => {
    let answer!: () => void;
    slow = new Promise<void>((r) => (answer = r));
    const m = await withTicket();
    slow = null;
    await fileIt(m);
    answer();
    await new Promise((r) => setTimeout(r));
    expect(m.draw().querySelector(".help-ticket a")!.getAttribute("data-href")).toBe(LINK);
  });

  it("Help says when the ticket was kept without its diagnostics, and still knows it was filed after a restart", async () => {
    dropped = true;
    const after = await fileIt(await withTicket());
    const thread = recorded();
    expect(thread[0].text).toBe("Filed. The Yoke team replies by email and on the ticket's page. There was no room for the diagnostics, so only your message was kept.");
    expect(after.querySelector(".help-ticket a")!.getAttribute("data-href")).toBe(LINK);
    expect(after.querySelector(".help-card")).toBeNull();
    // The line alone says it was filed: with its link lost, the person is told where to find it.
    kept = {};
    vi.resetModules();
    const m = await load();
    m.chat.threads.set("p", [...asked, ...thread] as never);
    m.draw();
    await vi.waitFor(() => expect(m.draw().querySelector(".help-ticket")?.textContent).toContain("doesn't have this ticket's link"));
    expect(m.draw().querySelector(".help-card")).toBeNull();
  });

  it("unticking diagnostics previews and sends none", async () => {
    const m = await withTicket();
    const box = m.el().querySelector<HTMLInputElement>(".help-card input[name=include]")!;
    box.checked = false;
    box.dispatchEvent(new Event("change"));
    const card = m.el().querySelector(".help-card")!;
    expect(card.querySelector("pre")!.textContent).toBe("(no diagnostics)");
    [...card.querySelectorAll("button")].find((b) => b.textContent === "File")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("report_send", expect.anything()));
    expect((call.mock.calls.find(([c]) => c === "report_send")![1] as { report: { diagnostics: unknown } }).report.diagnostics).toBeNull();
  });

  it("Not now files nothing, and Help says so", async () => {
    const m = await withTicket();
    [...m.el().querySelectorAll<HTMLButtonElement>(".help-card button")].find((b) => b.textContent === "Not now")!.click();
    await vi.waitFor(() => expect(recorded()).toHaveLength(1));
    expect(call).not.toHaveBeenCalledWith("report_send", expect.anything());
    expect(m.el().querySelector(".help-card")).toBeNull();
  });
});

describe("ticket blocks", () => {
  it("are hidden in any shape: followed by more text, on one line, or never closed", async () => {
    const { ticketIn, withoutTicket } = await import("../help");
    const trailing = "Worth a ticket.\n\n<!-- yoke:ticket\nsubject: Offline\nsummary: shows offline\n-->\n\nAnything else?";
    expect(withoutTicket(trailing)).toBe("Worth a ticket.\n\nAnything else?");
    expect(ticketIn(trailing)).toEqual({ subject: "Offline", summary: "shows offline" });
    expect(withoutTicket("Worth a ticket. <!-- yoke:ticket subject: Offline summary: shows offline -->")).toBe("Worth a ticket.");
    expect(withoutTicket("Worth a ticket.\n<!-- yoke:ticket\nsubject: Offline\nsummary: shows offline")).toBe("Worth a ticket.");
    expect(ticketIn("Worth a ticket.\n<!-- yoke:ticket\nsubject: Offline\nsummary: shows offline")).toEqual({ subject: "Offline", summary: "shows offline" });
  });

  it("need a subject and a summary, and the reply shows without them", async () => {
    const { ticketIn, withoutTicket, continueHelp } = await import("../help");
    expect(ticketIn(TICKET_REPLY)).toEqual({ subject: "Kitchen unreachable after update", summary: "After updating to 0.1.3 the project shows offline.\nRestarting didn't help." });
    expect(ticketIn("<!-- yoke:ticket\nsubject: x\n-->")).toBeNull();
    expect(ticketIn("<!-- yoke:ticket\nsubject: Offline\nsummary: It shows offline.\nError: kitchen unreachable\nSteps: restart\n-->")).toEqual({ subject: "Offline", summary: "It shows offline.\nError: kitchen unreachable\nSteps: restart" });
    expect(withoutTicket(TICKET_REPLY)).toBe("Yoke can't reach the kitchen; that's a bug on our side.");
    expect(continueHelp("@AP hi", [{ id: "h", at: 1, text: "@help", to: "", label: "@help", replies: [], answered: true, bot: "help", author: { name: "", role: "host" } }])).toBe("@AP hi");
  });
});
