import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { mode: { kind: "view" } } }));
vi.mock("./app", () => app);
const stop = vi.hoisted(() => ({ running: true }));
const onStop = vi.hoisted(() => [] as (() => void)[]);
vi.mock("./stopSignal", () => ({ connectionsRunning: () => stop.running, onStop: (fn: () => void) => void onStop.push(fn) }));
const stopThenResume = () => {
  stop.running = false;
  for (const fn of onStop) fn();
  stop.running = true;
};
const signin = vi.hoisted(() => ({ signedIn: vi.fn((_what: string, then: () => void) => then()) }));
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
