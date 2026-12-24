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

it("asks before Escape in the box or the X loses a ticket being written, but not over its first words", async () => {
  const { startTicket, closeTicket, openTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  const { closeSidePanel } = await import("./sidePanel");
  const p = { id: "p1", name: "Site" } as never;
  const asked = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
  const begin = () => {
    closeTicket();
    ticketPanel(p);
    startTicket(p, "I need support for...");
    const panel = ticketPanel(p)!;
    document.body.replaceChildren(panel);
    return { panel, box: panel.querySelector("textarea")! };
  };
  expect(closeSidePanel(begin().box)).toBe(true);
  expect([asked(), openTicket()]).toEqual([null, null]);
  for (const x of [false, true]) {
    const { panel, box } = begin();
    box.dispatchEvent(new Event("beforeinput", { bubbles: true }));
    box.value = "My agents stopped";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    if (x) panel.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
    else closeSidePanel(box);
    expect(asked()!.querySelector("h2")!.textContent).toBe("Discard what you typed?");
    expect(openTicket()).not.toBeNull();
    asked()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
    expect(openTicket()).toBeNull();
  }
});
