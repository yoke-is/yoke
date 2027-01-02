import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { mode: { kind: "view" } } }));
vi.mock("./app", () => app);
const stop = vi.hoisted(() => ({ running: true, resume: () => {} }));
const onStop = vi.hoisted(() => [] as (() => void)[]);
vi.mock("./stopSignal", () => ({ connectionsRunning: () => stop.running, onResume: (f: () => void) => void (stop.resume = f), onStop: (f: () => void) => void onStop.push(f) }));
const stopThenResume = () => {
  stop.running = false;
  for (const fn of onStop) fn();
  stop.running = true;
};
const who = vi.hoisted(() => ({ id: "user_a" as string | null }));
const signin = vi.hoisted(() => ({ signedIn: vi.fn((_what: string, then: () => void) => then()), signedInPerson: () => (who.id ? { user_id: who.id } : null),
  // As the real one: the person is forgotten, and `then` waits for the next sign-in.
  signInAgain: vi.fn((e: unknown, _what: string, then: () => void) => {
    if ((e as { kind?: string }).kind !== "auth") return false;
    who.id = null;
    app.render();
    signin.back = then;
    return true;
  }), back: () => {} }));
vi.mock("./signin", () => signin);
vi.mock("./components/toast", () => ({ toast: vi.fn() }));

const P = { id: "p1", name: "Site" } as never;
const Q = { id: "p2", name: "Other" } as never;
const URL_ = "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef";
const ticket = (messages: [string, string][], status = "awaiting_support") => ({
  number: 42, subject: "I need support for my agents", url: URL_, status,
  messages: messages.map(([role, body]) => ({ role, body, created_at: "2026-12-21T00:00:00Z" })),
});
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

describe("support ticket", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
    app.render.mockReset();
    signin.signedIn.mockClear();
    signin.signedIn.mockImplementation((_what: string, then: () => void) => then());
    stop.running = true;
    who.id = "user_a";
  });

  it("makes nothing until the first Send, which makes the ticket after a sign-in, and later Sends answer in it", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "I need support for...");
    expect(t.openTicket()).toMatchObject({ project: "p1", prefill: "I need support for...", ticket: null });
    expect(app.call).not.toHaveBeenCalled();
    app.call.mockResolvedValueOnce(ticket([["user", "I need support for my agents"]]));
    expect(await t.sendTicket("I need support for my agents")).toBe(true);
    expect(signin.signedIn).toHaveBeenCalledWith("Create a ticket", expect.any(Function));
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_create", { message: "I need support for my agents" });
    expect(t.openTicket()?.ticket?.number).toBe(42);
    app.call.mockResolvedValueOnce(ticket([["user", "I need support for my agents"], ["user", "Still stuck"]]));
    expect(await t.sendTicket("Still stuck")).toBe(true);
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_send", { number: 42, message: "Still stuck" });
    // An answer needs no sign-in: the ticket's own link is enough.
    expect(signin.signedIn).toHaveBeenCalledTimes(1);
    t.resetTicket();
  });

  it("keeps the words and says why when a Send fails, in the words the backend gave", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "I need support for...");
    app.call.mockRejectedValueOnce({ kind: "support", message: "Too many messages. Wait a minute, then try again." });
    expect(await t.sendTicket("help")).toBe(false);
    expect(t.openTicket()).toMatchObject({ ticket: null, error: "Too many messages. Wait a minute, then try again.", sending: false });
    // Anything else is not shown as it came.
    app.call.mockRejectedValueOnce({ kind: "failed", message: "JoinError: task 12 panicked" });
    expect(await t.sendTicket("help")).toBe(false);
    expect(t.openTicket()?.error).toBe("Yoke couldn't send that. Try again.");
  });

  it("sends nothing while everything is stopped, and reads nothing", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "");
    stop.running = false;
    expect(await t.sendTicket("help")).toBe(false);
    expect(t.ticketError(t.openTicket()!)).toBe("Everything is stopped. Resume to send.");
    expect(app.call).not.toHaveBeenCalled();
    stop.running = true;
    expect(t.ticketError(t.openTicket()!)).toBeNull();
  });

  it("takes one Send at a time: a second press while the first is out sends nothing", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "");
    const made = deferred<unknown>();
    app.call.mockReturnValueOnce(made.promise);
    const first = t.sendTicket("help");
    expect(await t.sendTicket("help")).toBe(false);
    made.resolve(ticket([["user", "help"]]));
    expect(await first).toBe(true);
    expect(app.call).toHaveBeenCalledTimes(1);
    t.resetTicket();
  });

  it("makes one ticket from two presses while the sign-in is still being read", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "");
    const waiting: (() => void)[] = [];
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    app.call.mockResolvedValue(ticket([["user", "help"]]));
    const first = t.sendTicket("help");
    const second = t.sendTicket("help");
    for (const then of waiting) then();
    expect([await first, await second]).toEqual([true, false]);
    expect(app.call.mock.calls.filter((c) => c[0] === "support_ticket_create")).toHaveLength(1);
    expect(app.call.mock.calls.filter((c) => c[0] === "support_ticket_send")).toHaveLength(0);
    t.resetTicket();
  });

  it("sends nothing when the panel is closed, or everything is stopped, while the sign-in is still being read", async () => {
    const t = await import("./supportTicket");
    const waiting: (() => void)[] = [];
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    t.startTicket(P, "");
    const closed = t.sendTicket("help");
    t.closeTicket();
    waiting.pop()!();
    expect(await closed).toBe(false);
    t.startTicket(P, "");
    const replaced = t.sendTicket("help");
    t.startTicket(Q, "");
    waiting.pop()!();
    expect(await replaced).toBe(false);
    const stopped = t.sendTicket("help");
    stop.running = false;
    waiting.pop()!();
    expect(await stopped).toBe(false);
    expect(t.openTicket()?.error).toBe("Everything is stopped. Resume to send.");
    expect(app.call).not.toHaveBeenCalled();
    t.resetTicket();
  });

  it("shows the ticket a waiting Send makes when Create ticket is pressed again during the sign-in", async () => {
    const t = await import("./supportTicket");
    const waiting: (() => void)[] = [];
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    app.call.mockResolvedValueOnce(ticket([["user", "help"]]));
    t.startTicket(P, "I need support for...");
    const sent = t.sendTicket("help");
    t.startTicket(P, "I need support for...");
    waiting.pop()!();
    expect(await sent).toBe(true);
    expect(t.openTicket()?.ticket?.number).toBe(42);
    t.resetTicket();
  });

  it("shows an answer that went but couldn't be read back, as waiting for support", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "");
    app.call.mockResolvedValueOnce(ticket([["user", "help"], ["admin", "Which version?"]], "awaiting_user"));
    await t.sendTicket("help");
    app.call.mockResolvedValueOnce(null);
    expect(await t.sendTicket(" 0.1.30 ")).toBe(true);
    expect(t.openTicket()).toMatchObject({ error: null, ticket: { number: 42, status: "awaiting_support" } });
    expect(t.openTicket()?.ticket?.messages.map((m) => [m.role, m.body])).toEqual([["user", "help"], ["admin", "Which version?"], ["user", "0.1.30"]]);
    t.resetTicket();
  });

  it("keeps why a Send failed through later reads, and a read's own failure only until one works", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "");
    app.call.mockResolvedValueOnce(ticket([["user", "help"]]));
    await t.sendTicket("help");
    app.call.mockRejectedValueOnce({ kind: "support", message: "Too many messages. Wait a minute, then try again." });
    await t.sendTicket("Thanks");
    app.call.mockRejectedValueOnce({ kind: "failed", message: "JoinError" });
    await t.refreshTicket();
    expect(t.openTicket()).toMatchObject({ error: "Too many messages. Wait a minute, then try again.", readError: "Yoke couldn't check for support's answer." });
    app.call.mockResolvedValueOnce(ticket([["user", "help"]]));
    await t.refreshTicket();
    expect(t.openTicket()).toMatchObject({ error: "Too many messages. Wait a minute, then try again.", readError: null });
    t.resetTicket();
  });

  it("keeps a ticket being made when Create ticket is pressed again in its project, and replaces it in another", async () => {
    const t = await import("./supportTicket");
    t.startTicket(P, "I need support for...");
    const made = deferred<unknown>();
    app.call.mockReturnValueOnce(made.promise);
    const sent = t.sendTicket("help");
    t.startTicket(P, "I need support for...");
    made.resolve(ticket([["user", "help"]]));
    await sent;
    expect(t.openTicket()?.ticket?.number).toBe(42);
    t.startTicket(P, "I need support for...");
    expect(t.openTicket()?.ticket?.number).toBe(42);
    t.startTicket(Q, "I need support for...");
    expect(t.openTicket()).toMatchObject({ project: "p2", ticket: null });
    t.resetTicket();
  });

  it("closing while the ticket is being made leaves nothing open and nothing polling", async () => {
    vi.useFakeTimers();
    try {
      const t = await import("./supportTicket");
      t.startTicket(P, "");
      const made = deferred<unknown>();
      app.call.mockReturnValueOnce(made.promise);
      const sent = t.sendTicket("help");
      t.closeTicket();
      made.resolve(ticket([["user", "help"]]));
      await sent;
      expect(t.openTicket()).toBeNull();
      app.call.mockClear();
      await vi.advanceTimersByTimeAsync(t.TICKET_POLL_MS * 2);
      expect(app.call).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads support's answers every 30 s while open, never while stopped, and a read a Send overtook is dropped", async () => {
    vi.useFakeTimers();
    try {
      const t = await import("./supportTicket");
      t.startTicket(P, "");
      app.call.mockResolvedValueOnce(ticket([["user", "help"]]));
      await t.sendTicket("help");
      app.call.mockResolvedValueOnce(ticket([["user", "help"], ["admin", "On it"]], "awaiting_user"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(app.call).toHaveBeenLastCalledWith("support_ticket_read", { number: 42 });
      expect(t.openTicket()?.ticket?.status).toBe("awaiting_user");
      stop.running = false;
      app.call.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(app.call).not.toHaveBeenCalled();
      stop.running = true;
      // A read goes out, a Send starts and ends, then the read comes back with the thread from before.
      const read = deferred<unknown>();
      app.call.mockReturnValueOnce(read.promise);
      await vi.advanceTimersByTimeAsync(30_000);
      app.call.mockResolvedValueOnce(ticket([["user", "help"], ["admin", "On it"], ["user", "Thanks"]]));
      await t.sendTicket("Thanks");
      read.resolve(ticket([["user", "help"], ["admin", "On it"]], "awaiting_user"));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.openTicket()?.ticket?.messages.map((m) => m.body)).toEqual(["help", "On it", "Thanks"]);
      t.resetTicket();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Create ticket on a Mac, starting the ticket with the offer's words", async () => {
    const help = await import("./help");
    const t = await import("./supportTicket");
    expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("ticket");
    const makeRoom = vi.fn();
    t.provideTicket(makeRoom);
    const offer = help.readyHelpOffers().find((o) => o.key === "ticket")!;
    offer.open(P, offer.prefill);
    expect(t.openTicket()).toMatchObject({ project: "p1", prefill: "I need support for..." });
    // It closes the panels that would cover the ticket.
    expect(makeRoom.mock.calls).toEqual([["p1"]]);
    t.resetTicket();
  });

  const SELECTION = {
    context: ["[Selected in Yoke]", "Board: the user dragged a box over part of the Yoke window and is asking about what it covers.", "Each line below is one element under the box, as Yoke describes it (no screenshot):",
      '{"kind":"region","text":"Save is greyed out"}', '{"kind":"agent","name":"zqxv","busy":true}', "[End of selection]"].join("\n"),
    picture: "data:image/png;base64,aGk=",
  };
  const MESSAGE = ["About “Save is greyed out” and 1 more", "", "Board",
    "kind: region, text: Save is greyed out", "kind: agent, name: zqxv, busy: true"].join("\n");

  it("makes one bug ticket about a selection with its picture, at once, and later words answer in it", async () => {
    const t = await import("./supportTicket");
    const { bugReport } = await import("./help");
    const room = vi.fn();
    t.provideSelectionTicket(room);
    const made = deferred<unknown>();
    app.call.mockReturnValueOnce(made.promise);
    bugReport()!(P, SELECTION);
    expect(room).toHaveBeenCalledExactlyOnceWith("p1");
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledExactlyOnceWith("support_ticket_create", { message: MESSAGE, bug: true, picture: SELECTION.picture }));
    // While it is out: another press on the button, another selection, and Create ticket.
    expect(await t.sendSelection()).toBe(false);
    bugReport()!(P, { ...SELECTION, picture: "data:image/png;base64,eA==" });
    t.startTicket(P, "I need support for...");
    expect(t.openTicket()?.selection?.picture).toBe(SELECTION.picture);
    expect(app.call).toHaveBeenCalledTimes(1);
    made.resolve(ticket([["user", MESSAGE]]));
    await vi.waitFor(() => expect(t.openTicket()?.ticket?.number).toBe(42));
    expect(await t.sendSelection()).toBe(false);
    app.call.mockResolvedValueOnce(ticket([["user", MESSAGE], ["user", "Since today"]]));
    expect(await t.sendTicket("Since today")).toBe(true);
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_send", { number: 42, message: "Since today" });
    expect(app.call).toHaveBeenCalledTimes(2);
    expect(t.openTicket()?.selection?.dropped).toBe(false);
    t.resetTicket();
  });

  it("sends a selection's ticket again after a failure, but never once yoke.is has it", async () => {
    const t = await import("./supportTicket");
    app.call.mockRejectedValueOnce({ kind: "support", message: "Yoke couldn't reach yoke.is." });
    t.reportSelection(P, SELECTION);
    await vi.waitFor(() => expect(t.openTicket()).toMatchObject({ ticket: null, sending: false, error: "Yoke couldn't reach yoke.is." }));
    expect(await t.sendTicket("a comment")).toBe(false);
    app.call.mockRejectedValueOnce({ kind: "support-made", message: "Yoke made the ticket but couldn't save its link on this Mac." });
    expect(await t.sendSelection()).toBe(false);
    expect(t.openTicket()).toMatchObject({ error: "Yoke made the ticket but couldn't save its link on this Mac.", selection: { made: true } });
    expect(await t.sendSelection()).toBe(false);
    expect(app.call).toHaveBeenCalledTimes(2);
    t.resetTicket();
  });

  it("waits for the sign-in with a selection, makes one ticket from two presses, and none once closed or stopped", async () => {
    const t = await import("./supportTicket");
    const waiting: (() => void)[] = [];
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    t.reportSelection(P, SELECTION);
    void t.sendSelection();
    expect([waiting.length, app.call.mock.calls.length]).toEqual([2, 0]);
    app.call.mockResolvedValueOnce(ticket([["user", MESSAGE]]));
    waiting[0]();
    await vi.waitFor(() => expect(t.openTicket()?.ticket?.number).toBe(42));
    waiting[1]();
    await new Promise((r) => setTimeout(r));
    expect(app.call).toHaveBeenCalledTimes(1);
    t.reportSelection(P, SELECTION);
    t.closeTicket();
    waiting[2]();
    t.reportSelection(P, SELECTION);
    stop.running = false;
    waiting[3]();
    await new Promise((r) => setTimeout(r));
    expect(app.call).toHaveBeenCalledTimes(1);
    expect(t.openTicket()?.error).toBe("Everything is stopped. Resume to send.");
    t.resetTicket();
  });

  it("sends nothing when everything is stopped while the picture is being made smaller", async () => {
    const t = await import("./supportTicket");
    t.reportSelection(P, SELECTION);
    expect(t.openTicket()?.sending).toBe(true);
    stop.running = false;
    await vi.waitFor(() => expect(t.openTicket()?.sending).toBe(false));
    expect(app.call).not.toHaveBeenCalled();
    expect(t.openTicket()?.error).toBe("Everything is stopped. Resume to send.");
    t.resetTicket();
  });

  it("sends nothing for a press that Stop caught waiting, even once resumed: it takes another press", async () => {
    const t = await import("./supportTicket");
    const waiting: (() => void)[] = [];
    const stopped = "Everything was stopped before this was sent. Try again.";
    const settle = () => new Promise((r) => setTimeout(r));
    // While the sign-in is being read.
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    t.reportSelection(P, SELECTION);
    stopThenResume();
    waiting[0]();
    await settle();
    expect([app.call.mock.calls.length, t.openTicket()?.error]).toEqual([0, stopped]);
    // The same when the sign-in ends while everything is still stopped.
    void t.sendSelection();
    stop.running = false;
    waiting[1]();
    await settle();
    expect(t.ticketError(t.openTicket()!)).toBe("Everything is stopped. Resume to send.");
    stop.running = true;
    expect([app.call.mock.calls.length, t.ticketError(t.openTicket()!)]).toEqual([0, stopped]);
    waiting.pop();
    // While the picture is being made smaller.
    signin.signedIn.mockImplementation((_what: string, then: () => void) => then());
    void t.sendSelection();
    expect(t.openTicket()?.sending).toBe(true);
    stopThenResume();
    await settle();
    expect([app.call.mock.calls.length, t.openTicket()?.error, t.openTicket()?.sending]).toEqual([0, stopped, false]);
    // One already sent keeps what came of it.
    const made = deferred<unknown>();
    app.call.mockReturnValueOnce(made.promise);
    const again = t.sendSelection();
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledTimes(1));
    stopThenResume();
    made.resolve(ticket([["user", MESSAGE]]));
    expect(await again).toBe(true);
    expect([t.openTicket()?.ticket?.number, t.openTicket()?.error]).toEqual([42, null]);
    t.resetTicket();
    // Create ticket's first Send waits for the sign-in too.
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void waiting.push(then));
    t.startTicket(P, "");
    const send = t.sendTicket("My agents stopped");
    stopThenResume();
    waiting[1]();
    expect(await send).toBe(false);
    expect([app.call.mock.calls.length, t.openTicket()?.error]).toEqual([1, stopped]);
    // An old press that comes back after a new one made the ticket says nothing.
    const late = t.sendTicket("My agents stopped");
    stopThenResume();
    app.call.mockResolvedValueOnce(ticket([["user", "My agents stopped"]]));
    const fresh = t.sendTicket("My agents stopped");
    waiting[3]();
    expect(await fresh).toBe(true);
    waiting[2]();
    expect(await late).toBe(false);
    expect([app.call.mock.calls.length, t.openTicket()?.error]).toEqual([2, null]);
    t.resetTicket();
  });

  it("keeps an answer half written on another ticket when a selection's ticket is closed, sent or not", async () => {
    const t = await import("./supportTicket");
    const listed = { number: 42, subject: "Older", status: "awaiting_support", updated_at: "", url: URL_, signed_in: true };
    app.call.mockResolvedValue(ticket([["user", "Hi"]]));
    t.startTicket(P, "");
    expect(await t.sendTicket("Hi")).toBe(true);
    t.openTicket()!.draft = "It also happens on";
    app.call.mockRejectedValueOnce({ kind: "support", message: "Yoke couldn't reach yoke.is." });
    t.reportSelection(P, SELECTION);
    await vi.waitFor(() => expect(t.openTicket()?.error).toBe("Yoke couldn't reach yoke.is."));
    t.closeTicket();
    t.startTicket(P, "");
    t.showTicket(listed);
    expect(t.openTicket()).toMatchObject({ ticket: { number: 42 }, draft: "It also happens on" });
    // Nor does closing one that went.
    app.call.mockResolvedValueOnce({ ...ticket([["user", "About"]]), number: 43 });
    t.reportSelection(P, SELECTION);
    await vi.waitFor(() => expect(t.openTicket()?.ticket?.number).toBe(43));
    t.closeTicket();
    t.startTicket(P, "");
    t.showTicket(listed);
    expect(t.openTicket()?.draft).toBe("It also happens on");
    // Closing that ticket's own panel throws them away, as before.
    t.closeTicket();
    t.startTicket(P, "");
    t.showTicket(listed);
    expect(t.openTicket()?.draft).toBe("");
    t.resetTicket();
  });

  it("keeps the panel on the screen Get support was pressed on when another ticket is picked from the list there", async () => {
    const t = await import("./supportTicket");
    app.state.mode.kind = "settings";
    try {
      app.call.mockResolvedValue(ticket([["user", MESSAGE]]));
      t.reportSelection(P, SELECTION);
      await vi.waitFor(() => expect(t.openTicket()?.ticket?.number).toBe(42));
      expect(t.ticketAskedHere()).toBe(true);
      t.openTicketList();
      t.showTicket({ number: 7, subject: "Older", status: "resolved", updated_at: "", url: URL_, signed_in: true });
      expect([t.openTicket()?.ticket?.number, t.ticketAskedHere()]).toEqual([7, true]);
      app.state.mode.kind = "inbox";
      expect(t.ticketAskedHere()).toBe(false);
      // One asked for in Help shows only in its project.
      t.closeTicket();
      t.startTicket(P, "");
      expect(t.ticketAskedHere()).toBe(false);
    } finally {
      app.state.mode.kind = "view";
      t.resetTicket();
    }
  });

  it("says when the picture was left out: yoke.is had no room, or it couldn't be made small enough", async () => {
    const t = await import("./supportTicket");
    app.call.mockResolvedValueOnce({ ...ticket([["user", MESSAGE]]), picture_dropped: true });
    t.reportSelection(P, SELECTION);
    await vi.waitFor(() => expect(t.openTicket()?.selection?.dropped).toBe(true));
    app.call.mockReset();
    app.call.mockResolvedValueOnce(ticket([["user", MESSAGE]]));
    // No canvas here, so a picture over the limit can't be redrawn.
    t.reportSelection(P, { ...SELECTION, picture: "data:image/png;base64,".padEnd(410 * 1024, "A") });
    await vi.waitFor(() => expect(t.openTicket()?.ticket).toBeTruthy());
    expect(app.call).toHaveBeenCalledExactlyOnceWith("support_ticket_create", { message: MESSAGE, bug: true });
    expect(t.openTicket()?.selection?.dropped).toBe(true);
    t.resetTicket();
  });

  it("names a folder without the person's account on this Mac", async () => {
    const { selectionMessage } = await import("./supportTicket");
    expect(selectionMessage('[Selected in Yoke]\nBoard\n{"kind":"project","name":"Site","folder":"/Users/zqxv/agents/site"}\n[End of selection]'))
      .toBe("About project Site\n\nBoard\nkind: project, name: Site, folder: ~/agents/site");
  });

  it("cuts a selection's words to what one message takes, never through a character", async () => {
    const { selectionMessage } = await import("./supportTicket");
    for (const pad of ["", "x"]) {
      const m = selectionMessage(["[Selected in Yoke]", "Chat", JSON.stringify({ kind: "region", text: pad + "😀".repeat(5000) }), "[End of selection]"].join("\n"));
      expect(m.length).toBeLessThanOrEqual(8000);
      expect(m.length).toBeGreaterThan(7990);
      expect(m).toMatch(/😀…$/u);
    }
  });
});

describe("a new ticket whose Send finds the saved sign-in ended", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const created = () => app.call.mock.calls.filter((c) => c[0] === "support_ticket_create").map((c) => c[1].message);
  const NOT_SENT = "This wasn't sent. Press Create ticket to send it.";
  /** "help" typed and pressed, and `during` done while the Send is out; then the Sign in step, held open. */
  async function lapsed(during?: (t: typeof import("./supportTicket")) => void) {
    vi.resetModules();
    app.call.mockReset();
    app.render.mockReset();
    signin.signInAgain.mockClear();
    signin.signedIn.mockImplementation((_what: string, then: () => void) => then());
    signin.back = () => {};
    stop.running = true;
    who.id = "user_a";
    const t = await import("./supportTicket");
    t.startTicket(P, "I need support for...");
    const o = t.openTicket()!;
    o.draft = "help";
    const out = deferred<unknown>();
    app.call.mockReturnValueOnce(out.promise);
    const went = vi.fn();
    void t.sendTicket("help").then(went);
    during?.(t);
    out.reject({ kind: "auth", message: "Sign in to Yoke to make a ticket." });
    await settle();
    app.call.mockImplementation(async (_cmd: string, a: { message: string }) => ticket([["user", a.message]]));
    return { t, o, went, back: signin.back };
  }

  it("asks for the sign-in with the words kept, and signing in sends them exactly once", async () => {
    const { t, o, went, back } = await lapsed();
    expect(signin.signInAgain).toHaveBeenLastCalledWith(expect.anything(), "Create a ticket", expect.any(Function));
    expect(t.openTicket()).toMatchObject({ draft: "help", ticket: null, error: null, sending: false });
    expect(went).not.toHaveBeenCalled();
    who.id = "user_a";
    back();
    back();
    await settle();
    back();
    await settle();
    expect(created()).toEqual(["help", "help"]); // The refused one, then the one that went.
    expect(went.mock.calls).toEqual([[true]]);
    expect(t.openTicket()).toBe(o);
    expect(o).toMatchObject({ draft: "", error: null, ticket: { number: 42 } });
    t.resetTicket();
  });

  it("cancelled, sends nothing and keeps the words, also once they sign in some other way; the next press sends them", async () => {
    const { t, back } = await lapsed();
    who.id = "user_a";
    t.openTicket();
    await settle();
    expect(signin.signInAgain).toHaveBeenCalledTimes(1);
    expect(created()).toEqual(["help"]);
    expect(t.openTicket()).toMatchObject({ draft: "help", ticket: null, error: null, sending: false });
    expect(await t.sendTicket("help")).toBe(true);
    back();
    await settle();
    expect(created()).toEqual(["help", "help"]);
    t.resetTicket();
  });

  type T = typeof import("./supportTicket");
  const edit = (t: T) => void (t.openTicket()!.draft = "help me");
  const STOPPED_FIRST = "Everything was stopped before this was sent. Try again.";
  // Each thing that can happen while the Send is out or the Sign in step waits, then the sign-in finishing.
  it.each<[string, "out" | "waiting", (t: T) => void, string | null | undefined]>([
    ["the words are edited", "out", edit, NOT_SENT],
    ["the words are edited", "waiting", edit, NOT_SENT],
    ["everything is stopped and resumed", "out", stopThenResume, STOPPED_FIRST],
    ["everything is stopped and resumed", "waiting", stopThenResume, STOPPED_FIRST],
    ["everything is stopped", "waiting", () => { stopThenResume(); stop.running = false; }, "Everything is stopped. Resume to send."],
    ["someone else signs in", "waiting", () => void (who.id = "user_b"), NOT_SENT],
    ["the panel closes", "waiting", (t) => t.closeTicket(), undefined],
    ["the panel closes and opens again", "waiting", (t) => { t.closeTicket(); t.startTicket(P, "help"); }, null],
  ])("sends nothing more when %s while it is %s", async (_what, when, act, error) => {
    const { t, went, back } = await lapsed(when === "out" ? act : undefined);
    who.id = "user_a";
    if (when === "waiting") act(t);
    back();
    await settle();
    expect(created()).toEqual(["help"]);
    expect(went.mock.calls).toEqual([[false]]);
    expect(t.openTicket()?.error).toBe(error);
    expect(t.openTicket()?.ticket ?? null).toBeNull();
    t.resetTicket();
  });

  it.each<[string, string[], (t: T) => void, string | null]>([
    ["nothing else", ["help"], () => {}, null],
    ["the words edited", [], edit, NOT_SENT],
    ["the box cleared", [], (t) => void (t.openTicket()!.draft = ""), NOT_SENT],
    ["Stop and Resume", [], stopThenResume, STOPPED_FIRST],
  ])("pressed when already known to be signed out, then %s before the sign-in, sends %j", async (_what, sent, act, error) => {
    const { t } = await lapsed();
    t.closeTicket();
    app.call.mockClear();
    let signIn = () => {};
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void (signIn = then));
    t.startTicket(P, "");
    t.openTicket()!.draft = "help";
    const went = t.sendTicket("help");
    act(t);
    who.id = "user_a";
    signIn();
    expect(await went).toBe(sent.length > 0);
    signIn();
    await settle();
    expect([app.call.mock.calls.map((c) => c[1].message), t.openTicket()!.error]).toEqual([sent, error]);
    t.resetTicket();
  });

  it.each([["the panel closes", (t: T) => t.closeTicket()], ["they sign out", () => void (who.id = null)]])("asks for no sign-in when %s while the Send is out", async (_what, act) => {
    const { t, went } = await lapsed(act);
    expect(signin.signInAgain).not.toHaveBeenCalled();
    expect(went.mock.calls).toEqual([[false]]);
    t.resetTicket();
  });

  it("pressed again while the first press waits, sends once, for the second press", async () => {
    const { t, went, back } = await lapsed();
    let second = () => {};
    signin.signedIn.mockImplementation((_what: string, then: () => void) => void (second = then));
    const again = t.sendTicket("help");
    who.id = "user_a";
    back();
    second();
    expect(await again).toBe(true);
    expect(went.mock.calls).toEqual([[false]]);
    expect(created()).toEqual(["help", "help"]);
    t.resetTicket();
  });

  const PICTURE = { context: "", picture: "data:image/png;base64,aGk=" };
  /** Get support pressed on a selection, whose one ticket finds the saved sign-in ended. */
  async function lapsedSelection() {
    const { t } = await lapsed();
    app.call.mockReset();
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to make a ticket." });
    who.id = "user_a";
    t.reportSelection(P, PICTURE);
    await settle();
    app.call.mockResolvedValue(ticket([["user", "About"]]));
    return { t, back: signin.back };
  }

  it("asks for the sign-in for a selection's ticket too, and signing in sends its picture exactly once", async () => {
    const { t, back } = await lapsedSelection();
    expect(signin.signInAgain).toHaveBeenLastCalledWith(expect.anything(), "Get support", expect.any(Function));
    expect(t.openTicket()).toMatchObject({ ticket: null, error: null, sending: false, selection: { picture: PICTURE.picture } });
    who.id = "user_a";
    back();
    back();
    await settle();
    const sent = app.call.mock.calls.filter((c) => c[0] === "support_ticket_create").map((c) => c[1]);
    expect(sent).toEqual(Array(2).fill({ message: "About a part of the window\n\n", bug: true, picture: PICTURE.picture }));
    expect(t.openTicket()?.ticket?.number).toBe(42);
    t.resetTicket();
  });

  it.each<[string, (t: T) => void, string | null | undefined]>([
    ["someone else signs in", () => void (who.id = "user_b"), "Press Try again to send it."],
    ["everything is stopped and resumed", stopThenResume, STOPPED_FIRST],
    ["the panel closes", (t) => t.closeTicket(), undefined],
    ["Create ticket takes the panel", (t) => t.startTicket(P, "help"), null],
  ])("sends no selection's ticket when %s while the Sign in step waits", async (_what, act, error) => {
    const { t, back } = await lapsedSelection();
    who.id = "user_a";
    act(t);
    back();
    await settle();
    expect(created()).toHaveLength(1);
    expect(t.openTicket()?.error).toBe(error);
    t.resetTicket();
  });

  it("asks once: a sign-in refused again is said, and the next press asks anew", async () => {
    const { t, went, back } = await lapsed();
    who.id = "user_a";
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to make a ticket." });
    back();
    await settle();
    expect(signin.signInAgain).toHaveBeenCalledTimes(1);
    expect(went.mock.calls).toEqual([[false]]);
    expect(t.openTicket()).toMatchObject({ draft: "help", error: "Yoke couldn't send that. Try again." });
    t.resetTicket();
  });
});

describe("support ticket in the web app", () => {
  it("doesn't offer Create ticket: the browser can't keep a ticket's link", async () => {
    vi.resetModules();
    vi.doMock("./platform", () => ({ browserGuest: true }));
    try {
      const help = await import("./help");
      const t = await import("./supportTicket");
      t.provideTicket(() => {});
      expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("ticket");
    } finally {
      vi.doUnmock("./platform");
    }
  });
});

describe("all of a person's tickets", () => {
  const link = (n: number) => `https://yoke.is/support/t/#${String(n).repeat(8)}`;
  const row = (number: number) => ({ number, subject: `About ${number}`, status: "resolved", updated_at: "", url: link(number), signed_in: true });
  const read = (number: number, body: string) => ({ number, subject: `About ${number}`, url: link(number), status: "resolved", messages: [{ role: "user", body, created_at: "" }] });
  /** Ticket 42 made here, and the list open over it, its read still out. */
  async function opened() {
    vi.resetModules();
    app.call.mockReset();
    stop.running = true;
    who.id = "user_a";
    const t = await import("./supportTicket");
    signin.signedIn.mockImplementation((_what: string, then: () => void) => then());
    t.startTicket(P, "");
    app.call.mockResolvedValueOnce(ticket([["user", "help"]]));
    await t.sendTicket("help");
    const list = deferred<unknown>();
    app.call.mockReturnValueOnce(list.promise);
    t.openTicketList();
    return { t, list };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("a list read for one account never shows once another is signed in, whose own is read instead", async () => {
    const { t, list } = await opened();
    who.id = "user_b";
    app.call.mockResolvedValueOnce({ tickets: [row(7)], more: false });
    expect(t.ticketList()?.tickets).toBeNull();
    list.resolve({ tickets: [row(9)], more: false });
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("support_tickets_mine", { expectedUser: "user_b" });
    expect(t.ticketList()?.tickets?.map((x) => x.number)).toEqual([7]);
    t.resetTicket();
  });

  it("a list still being read when its account signs out never shows, and nothing more is asked", async () => {
    const { t, list } = await opened();
    who.id = null;
    app.call.mockClear();
    expect(t.listOwner()).toBe(false);
    list.resolve({ tickets: [row(9)], more: false });
    await settle();
    expect(t.ticketList()).toMatchObject({ tickets: null, loading: false });
    expect(app.call).not.toHaveBeenCalled();
    t.resetTicket();
  });

  it("a ticket picked from the list closes when its account signs out; one made here stays", async () => {
    const { t } = await opened();
    who.id = null;
    expect(t.openTicket()?.ticket?.number).toBe(42);
    who.id = "user_a";
    app.call.mockResolvedValue({ tickets: [], more: false });
    t.openTicketList();
    app.call.mockResolvedValue(read(9, "hi"));
    t.showTicket(row(9));
    expect(t.openTicket()?.ticket?.number).toBe(9);
    who.id = null;
    expect(t.openTicket()).toBeNull();
    t.resetTicket();
  });

  it("asks nothing while everything is stopped, and reads the list and the picked ticket on Resume", async () => {
    const { t, list } = await opened();
    list.resolve({ tickets: [row(9)], more: false });
    await settle();
    stop.running = false;
    app.call.mockReset();
    t.openTicketList();
    expect(t.listError(t.ticketList()!)).toBe("Everything is stopped. Resume to see your tickets.");
    t.showTicket(row(9));
    expect(app.call).not.toHaveBeenCalled();
    stop.running = true;
    app.call.mockResolvedValue(read(9, "hi"));
    stop.resume();
    await settle();
    expect(app.call.mock.calls).toEqual([["support_ticket_read", { number: 9, link: link(9) }]]);
    expect(t.openTicket()).toMatchObject({ unread: false, ticket: { messages: [{ body: "hi" }] } });
    t.resetTicket();
  });

  it("reads a picked ticket though the last one's read is still out, whose answer changes nothing", async () => {
    const { t } = await opened();
    const slow = deferred<unknown>();
    app.call.mockReturnValueOnce(slow.promise);
    void t.refreshTicket();
    app.call.mockResolvedValueOnce(read(9, "hi"));
    t.showTicket(row(9));
    await settle();
    slow.resolve(ticket([["user", "help"], ["admin", "old"]]));
    await settle();
    expect(t.openTicket()?.ticket).toMatchObject({ number: 9, messages: [{ body: "hi" }] });
    t.resetTicket();
  });

  it("an answer still on its way keeps its words until it went, and is sent with the ticket's own link", async () => {
    const { t } = await opened();
    app.call.mockResolvedValue(read(9, "hi"));
    t.showTicket(row(9));
    await settle();
    const nine = t.openTicket()!;
    const out = deferred<unknown>();
    nine.draft = "Thanks";
    app.call.mockReset();
    app.call.mockReturnValueOnce(out.promise);
    const sent = t.sendTicket("Thanks");
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_send", { number: 9, link: link(9), message: "Thanks" });
    app.call.mockResolvedValue(read(7, "seven"));
    t.openTicketList();
    t.showTicket(row(7));
    out.reject({ kind: "support", message: "Too many messages. Wait a minute, then try again." });
    expect(await sent).toBe(false);
    expect(t.openTicket()?.error).toBeNull();
    t.openTicketList();
    t.showTicket(row(9));
    expect(t.openTicket()).toMatchObject({ draft: "Thanks", error: "Too many messages. Wait a minute, then try again." });
    t.resetTicket();
  });

  it.each([
    ["user_a", "there", 9, "Half an ans"], ["user_a", "later, elsewhere", 9, "Half an ans"],
    ["user_b", "there", undefined, undefined], ["user_b", "later, elsewhere", undefined, undefined],
  ])("when the saved sign-in ended, asks for it again, and %s signing in %s gets ticket %s back", async (next, where, number, draft) => {
    const { t } = await opened();
    app.render.mockImplementation(() => void t.openTicket());
    app.call.mockResolvedValue(read(9, "hi"));
    t.showTicket(row(9));
    await settle();
    t.openTicket()!.draft = "Half an ans";
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to see your tickets." });
    t.openTicketList();
    await settle();
    expect(signin.signInAgain).toHaveBeenLastCalledWith(expect.anything(), "See your tickets", expect.any(Function));
    expect(t.openTicket()).toBeNull();
    who.id = next;
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string) => (cmd === "support_tickets_mine" ? { tickets: [row(9)], more: false } : read(9, "newer")));
    // Cancelled, the prompt's own callback never runs.
    if (where === "there") signin.back();
    else t.openTicket();
    await settle();
    expect(t.openTicket()?.ticket?.number).toBe(number);
    expect(t.openTicket()?.draft).toBe(draft);
    expect(t.openTicket()?.ticket?.messages[0].body).toBe(number && "newer");
    expect(t.ticketList()?.tickets?.map((x) => x.number)).toEqual(where === "there" ? number && [number] : undefined);
    app.render.mockReset();
    t.resetTicket();
  });

  /** Ticket `n` picked with a half-written answer, then the saved sign-in found ended as the list is read. */
  async function endedOn(n: number) {
    const { t } = await opened();
    app.call.mockResolvedValue(read(n, "hi"));
    t.showTicket(row(n));
    await settle();
    t.openTicket()!.draft = "Half an ans";
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to see your tickets." });
    t.openTicketList();
    await settle();
    app.call.mockReset();
    app.call.mockImplementation(async (cmd: string) => (cmd === "support_tickets_mine" ? { tickets: [row(n)], more: false } : read(n, "newer")));
    return t;
  }

  it.each([["still open", false], ["closed again", true]])("a new ticket started after the sign-in ended, %s, loses no half-written answer", async (_name, closed) => {
    const t = await endedOn(9);
    // The redraw the sign-in prompt causes.
    expect(t.openTicket()).toBeNull();
    t.startTicket(P, "");
    if (closed) t.closeTicket();
    who.id = "user_a";
    t.openTicket();
    if (!closed) t.showTicket(row(9));
    expect(t.openTicket()).toMatchObject({ draft: "Half an ans", ticket: { number: 9 } });
    t.resetTicket();
  });

  it.each([["user_a", "Half an ans"], ["user_b", ""]])("an answer half written in a ticket left for another is there after the sign-in ended for %s: '%s'", async (next, draft) => {
    const { t } = await opened();
    app.call.mockResolvedValue(read(9, "hi"));
    t.showTicket(row(9));
    await settle();
    t.openTicket()!.draft = "Half an ans";
    app.call.mockResolvedValue(read(7, "seven"));
    t.showTicket(row(7));
    await settle();
    expect(t.openTicket()?.ticket?.number).toBe(7);
    app.call.mockReset();
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to see your tickets." });
    t.openTicketList();
    await settle();
    expect(t.openTicket()).toBeNull();
    app.call.mockResolvedValue(read(9, "hi"));
    who.id = next;
    t.startTicket(P, "");
    t.showTicket(row(9));
    expect(t.openTicket()?.draft).toBe(draft);
    t.resetTicket();
  });

  it("an answer half written in another ticket is still there after a new ticket's Send found the sign-in ended", async () => {
    const { t } = await opened();
    app.call.mockResolvedValue(read(9, "hi"));
    t.showTicket(row(9));
    t.openTicket()!.draft = "Half an ans";
    t.showTicket(row(7));
    t.startTicket(Q, "");
    app.call.mockRejectedValueOnce({ kind: "auth", message: "Sign in to Yoke to make a ticket." });
    void t.sendTicket("help");
    await settle();
    t.openTicket();
    who.id = "user_a";
    t.openTicket();
    t.showTicket(row(9));
    expect(t.openTicket()?.draft).toBe("Half an ans");
    t.resetTicket();
  });

  it("the sign-in's end counts though no redraw reaches the panel before the next sign-in", async () => {
    const t = await endedOn(9);
    who.id = "user_a";
    signin.back();
    await settle();
    expect(t.openTicket()?.draft).toBe("Half an ans");
    expect(t.ticketList()?.tickets?.map((x) => x.number)).toEqual([9]);
    // Signing out for real afterwards leaves nothing to bring back.
    who.id = null;
    expect(t.openTicket()).toBeNull();
    who.id = "user_a";
    expect(t.openTicket()).toBeNull();
    t.resetTicket();
  });

  it("an answer that brought the whole chat back ends the loading a slow first read left", async () => {
    const { t } = await opened();
    app.call.mockReturnValueOnce(deferred<unknown>().promise);
    t.showTicket(row(9));
    expect(t.openTicket()?.unread).toBe(true);
    app.call.mockResolvedValueOnce(null);
    await t.sendTicket("Thanks");
    expect(t.openTicket()?.unread).toBe(true);
    app.call.mockResolvedValueOnce(read(9, "hi"));
    await t.sendTicket("Thanks");
    expect(t.openTicket()?.unread).toBe(false);
    t.resetTicket();
  });

  it("a ticket whose link was replaced works again once picked from the list", async () => {
    const { t } = await opened();
    app.call.mockRejectedValueOnce({ kind: "support-link", message: "This ticket's link no longer works." });
    await t.refreshTicket();
    expect(t.openTicket()?.linkDead).not.toBeNull();
    app.call.mockResolvedValue({ ...read(42, "help"), url: link(5) });
    t.openTicketList();
    t.showTicket({ ...row(42), url: link(5) });
    await settle();
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_read", { number: 42, link: link(5) });
    expect(t.openTicket()).toMatchObject({ linkDead: null, ticket: { url: link(5) } });
    t.resetTicket();
  });
});
