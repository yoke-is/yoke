// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { selected: "p1", view: "chat", mode: { kind: "view" }, projects: [] } }));
vi.mock("../app", () => app);
vi.mock("../stopSignal", () => ({ connectionsRunning: () => true }));
const signin = vi.hoisted(() => ({ then: null as null | (() => void) }));
vi.mock("../signin", () => ({ signedIn: (_what: string, then: () => void) => void (signin.then = then) }));
vi.mock("./chatTaskPanel", () => ({ chatTaskRequest: () => null }));

it("says the draft is kept while its Send waits on a sign-in, then that the ticket it made is open", async () => {
  const { startTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  const p = { id: "p1", name: "Site" } as never;
  startTicket(p, "I need support for...");
  const panel = ticketPanel(p)!;
  const box = panel.querySelector("textarea")!;
  const note = panel.querySelector<HTMLElement>(".ticket-asked")!;
  expect(note.hidden).toBe(true);
  box.value = "My agents stopped";
  panel.querySelector<HTMLButtonElement>(".ticket-send")!.click();
  startTicket(p, "Hi Ada Park, I need support for...");
  ticketPanel(p);
  expect(box.value).toBe("My agents stopped");
  expect([note.hidden, note.textContent]).toEqual([false, "Your draft is still here. To start over, close this panel."]);
  app.call.mockResolvedValueOnce({ number: 42, subject: "My agents stopped", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [{ role: "user", body: "My agents stopped", created_at: "" }] });
  signin.then!();
  await vi.waitFor(() => expect(box.value).toBe(""));
  expect(ticketPanel(p)).toBe(panel);
  expect([note.hidden, note.textContent]).toEqual([false, "Ticket #42 is open here. To start another, copy its link, then close this panel."]);
});

it("copies the link by a button that says so, through a redraw, and says when it couldn't", async () => {
  const { startTicket, sendTicket, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  const p = { id: "p1", name: "Site" } as never;
  startTicket(p, "");
  app.call.mockResolvedValueOnce({ number: 42, subject: "My agents stopped", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [] });
  const sent = sendTicket("My agents stopped");
  signin.then!();
  await sent;
  const copy = () => ticketPanel(p)!.querySelector<HTMLButtonElement>(".ticket-copy")!;
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValueOnce();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    expect(copy().textContent).toBe("Copy link");
    copy().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledExactlyOnceWith("https://yoke.is/support/t/#ab");
    expect(copy().textContent).toBe("Copied");
    await vi.advanceTimersByTimeAsync(3000);
    expect(copy().textContent).toBe("Copy link");
    const refused = new Error("refused");
    write.mockRejectedValueOnce(refused);
    copy().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(copy().textContent).toBe("Couldn't copy");
    expect(logged).toHaveBeenCalledExactlyOnceWith("copy", refused);
  } finally {
    vi.useRealTimers();
    write.mockRestore();
    logged.mockRestore();
    resetTicket();
  }
});

it("offers neither to copy a link that stopped working nor says anyone can read by it, until it works again", async () => {
  const { startTicket, sendTicket, refreshTicket, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  const p = { id: "p1", name: "Site" } as never;
  const made = { number: 42, subject: "My agents stopped", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [{ role: "user", body: "My agents stopped", created_at: "" }] };
  const dead = { kind: "support-link", message: "This ticket's link no longer works. If you replaced it, open the ticket from Your tickets on yoke.is." };
  const shown = () => {
    const panel = ticketPanel(p)!;
    return {
      number: panel.querySelector(".ticket-number")?.textContent,
      copy: !!panel.querySelector(".ticket-copy"),
      link: panel.textContent!.includes("Anyone with the link can read and answer this ticket."),
      error: panel.querySelector(".ticket-error")!.textContent,
      lines: panel.querySelectorAll(".ticket-line").length,
    };
  };
  const works = { number: "#42", copy: true, link: true, error: "", lines: 1 };
  const gone = { number: "#42", copy: false, link: false, error: dead.message, lines: 1 };
  startTicket(p, "");
  app.call.mockResolvedValueOnce(made);
  const sent = sendTicket("My agents stopped");
  signin.then!();
  await sent;
  expect(shown()).toEqual(works);
  app.call.mockRejectedValueOnce(dead);
  await refreshTicket();
  expect(shown()).toEqual(gone);
  // Asked for again, the panel doesn't send the person to copy it either.
  startTicket(p, "");
  expect(ticketPanel(p)!.querySelector(".ticket-asked")!.textContent).toBe("Ticket #42 is open here. To start another, close this panel.");
  app.call.mockResolvedValueOnce(made);
  await refreshTicket();
  expect(shown()).toEqual(works);
  // An answer the link refuses says the same; another failure says nothing of the link.
  app.call.mockRejectedValueOnce(dead);
  expect(await sendTicket("Any news?")).toBe(false);
  expect(shown()).toEqual(gone);
  // The link works at the next read: the answer still didn't go, and nothing calls the link dead.
  app.call.mockResolvedValueOnce(made);
  await refreshTicket();
  expect(shown()).toEqual({ ...works, error: "Yoke couldn't send that. Try again." });
  app.call.mockResolvedValueOnce(made);
  expect(await sendTicket("Any news?")).toBe(true);
  expect(shown()).toEqual(works);
  app.call.mockRejectedValueOnce({ kind: "support", message: "Too many messages. Wait a minute, then try again." });
  await refreshTicket();
  expect(shown()).toEqual({ ...works, error: "Too many messages. Wait a minute, then try again." });
  resetTicket();
});
