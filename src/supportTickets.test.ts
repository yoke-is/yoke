import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn() }));
vi.mock("./app", () => app);

const t = (number: number, message: number, kind = "new") => ({ number, kind, subject: `S${number}`, message, body: "b", created_at: "2026-12-21T10:00:00.000Z", url: `https://yoke.is/admin#t${number}` });
const page = (...tickets: unknown[]) => ({ ok: true, member: true, tickets, more: false });

describe("support tickets in the Inbox", () => {
  let who: string | null;
  const load = async () => {
    const s = await import("./supportTickets");
    s.setTicketAccount(() => who);
    return s;
  };
  const numbers = (s: Awaited<ReturnType<typeof load>>) => s.unreadTickets().map((x) => x.number);

  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    app.call.mockReset();
    app.render.mockReset();
    who = "user_ada";
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
  });

  it("shows a ticket once: read, it stays away over later reads and a restart, until its next message", async () => {
    let s = await load();
    app.call.mockResolvedValue(page(t(2, 9), t(1, 5)));
    await s.refreshTickets();
    expect(app.call).toHaveBeenCalledWith("support_ticket_updates", { expectedUser: "user_ada" });
    expect(numbers(s)).toEqual([2, 1]);
    s.markTicketsRead([s.unreadTickets()[0]]);
    expect(numbers(s)).toEqual([1]);
    vi.resetModules();
    s = await load();
    await s.refreshTickets();
    expect(numbers(s)).toEqual([1]);
    app.call.mockResolvedValue(page(t(2, 12, "message")));
    await s.refreshTickets();
    expect(numbers(s)).toEqual([2]);
  });

  it("shows another account none of this one's tickets, and keeps each one's marks apart", async () => {
    const s = await load();
    app.call.mockResolvedValue(page(t(1, 5)));
    await s.refreshTickets();
    s.markTicketsRead(s.unreadTickets());
    who = "user_bob";
    expect(numbers(s)).toEqual([]);
    await s.refreshTickets();
    expect(numbers(s)).toEqual([1]);
    who = null;
    expect(numbers(s)).toEqual([]);
    app.call.mockClear();
    await s.refreshTickets();
    expect(app.call).not.toHaveBeenCalled();
  });

  it("drops a read that lands after the account changed, or that the core answered for someone else", async () => {
    const s = await load();
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const out = s.refreshTickets();
    who = "user_bob";
    answer(page(t(1, 5)));
    await out;
    expect(numbers(s)).toEqual([]);
    who = "user_ada";
    expect(numbers(s)).toEqual([]);
    app.call.mockResolvedValueOnce(null);
    await s.refreshTickets();
    expect(numbers(s)).toEqual([]);
  });

  it("keeps the last tickets when a read fails, and reads again half a minute later", async () => {
    vi.useFakeTimers();
    const s = await load();
    app.call.mockResolvedValueOnce(page(t(1, 5))).mockRejectedValueOnce({ kind: "account", message: "x" }).mockResolvedValueOnce(page(t(2, 6), t(1, 5)));
    s.startTicketPolling(() => who);
    await vi.advanceTimersByTimeAsync(0);
    expect(numbers(s)).toEqual([1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(numbers(s)).toEqual([1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(numbers(s)).toEqual([2, 1]);
    expect(app.render).toHaveBeenCalledTimes(3);
  });

  it("reads at once for an account that is known only after the first tick, also while another read is out", async () => {
    vi.useFakeTimers();
    const s = await load();
    who = null;
    s.startTicketPolling(() => who);
    await vi.advanceTimersByTimeAsync(0);
    expect(app.call).not.toHaveBeenCalled();
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => { answer = r; })).mockResolvedValueOnce(page(t(2, 6)));
    who = "user_ada";
    s.unreadTickets();
    s.unreadTickets();
    await vi.advanceTimersByTimeAsync(0);
    expect(app.call).toHaveBeenCalledTimes(1);
    who = "user_bob";
    s.unreadTickets();
    await vi.advanceTimersByTimeAsync(0);
    answer(page(t(1, 5)));
    await vi.advanceTimersByTimeAsync(0);
    expect(app.call).toHaveBeenCalledTimes(2);
    expect(app.call).toHaveBeenLastCalledWith("support_ticket_updates", { expectedUser: "user_bob" });
    expect(numbers(s)).toEqual([2]);
  });

  it("says where the rest are when the site cut the list, for this account only", async () => {
    const s = await load();
    app.call.mockResolvedValueOnce({ ...page(t(1, 5)), more: true });
    await s.refreshTickets();
    expect(s.moreTickets()).toBe("https://yoke.is/admin");
    who = "user_bob";
    expect(s.moreTickets()).toBeNull();
    app.call.mockResolvedValueOnce({ ...page(t(1, 5, "reply")), member: false, more: true });
    await s.refreshTickets();
    expect(s.moreTickets()).toBe("https://yoke.is/support/mine");
    app.call.mockResolvedValueOnce(page(t(1, 5)));
    await s.refreshTickets();
    expect(s.moreTickets()).toBeNull();
  });
});
