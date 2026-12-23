import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn() }));
vi.mock("./app", () => app);
const stop = vi.hoisted(() => ({ running: true }));
vi.mock("./stopSignal", () => ({ connectionsRunning: () => stop.running }));
const signin = vi.hoisted(() => ({ signedIn: vi.fn((_what: string, then: () => void) => then()) }));
vi.mock("./signin", () => signin);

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

  it("offers Create ticket and the support mention on a Mac, starting the ticket with the offer's words", async () => {
    const help = await import("./help");
    const team = await import("./supportTeam");
    const t = await import("./supportTicket");
    expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("ticket");
    const makeRoom = vi.fn();
    t.provideTicket(makeRoom);
    const offer = help.readyHelpOffers().find((o) => o.key === "ticket")!;
    offer.open(P, offer.prefill);
    expect(t.openTicket()).toMatchObject({ project: "p1", prefill: "I need support for..." });
    team.supportMentionAction()!(Q, { handle: "cs_0011223344556677", name: "Ada Park" });
    expect(t.openTicket()).toMatchObject({ project: "p2", prefill: "Hi Ada Park, I need support for..." });
    // Each closes the panels that would cover the ticket.
    expect(makeRoom.mock.calls).toEqual([["p1"], ["p2"]]);
    // A piece that writes to the member themself takes the mention over.
    const dm = vi.fn();
    team.provideSupportMention(dm);
    team.supportMentionAction()!(P, { handle: "cs_0011223344556677", name: "Ada Park" });
    expect(dm).toHaveBeenCalledWith(P, { handle: "cs_0011223344556677", name: "Ada Park" });
    t.resetTicket();
  });
});

describe("support ticket in the web app", () => {
  it("offers neither Create ticket nor the mention: the browser can't keep a ticket's link", async () => {
    vi.resetModules();
    vi.doMock("./platform", () => ({ browserGuest: true }));
    try {
      const help = await import("./help");
      const team = await import("./supportTeam");
      const t = await import("./supportTicket");
      t.provideTicket(() => {});
      expect(help.readyHelpOffers().map((o) => o.key)).not.toContain("ticket");
      expect(team.supportMentionAction()).toBeNull();
    } finally {
      vi.doUnmock("./platform");
    }
  });
});
