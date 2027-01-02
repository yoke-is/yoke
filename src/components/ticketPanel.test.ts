// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { selected: "p1", view: "chat", mode: { kind: "view" }, projects: [] } }));
vi.mock("../app", () => app);
vi.mock("../stopSignal", () => ({ connectionsRunning: () => true, onResume: () => {}, onStop: () => {} }));
const signin = vi.hoisted(() => ({ then: null as null | (() => void), who: "user_a" as string | null }));
vi.mock("../signin", () => ({ signedIn: (_what: string, then: () => void) => void (signin.then = then), signedInPerson: () => (signin.who ? { user_id: signin.who } : null), signInAgain: () => false }));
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

it.each<[string, string, (box: HTMLTextAreaElement, again: (prefill: string) => void) => void]>([
  ["once when left alone", "I need support for...", () => {}],
  ["once when Create ticket puts the same words there", "I need support for...", (_box, again) => again("I need support for...")],
  ["never once cleared", "", (box) => { box.value = ""; box.dispatchEvent(new Event("input")); }],
  ["never once Create ticket puts others there", "Hi Ada Park, I need support for...", (_box, again) => again("Hi Ada Park, I need support for...")],
])("sends the words the box starts with, pressed before a sign-in, %s", async (_name, holds, act) => {
  const { startTicket, openTicket, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  app.call.mockReset().mockResolvedValue({ number: 42, subject: "", url: "", status: "", messages: [] });
  const p = { id: "p1", name: "Site" } as never;
  startTicket(p, "I need support for...");
  const box = ticketPanel(p)!.querySelector("textarea")!;
  ticketPanel(p)!.querySelector<HTMLButtonElement>(".ticket-send")!.click();
  act(box, (prefill) => { startTicket(p, prefill); ticketPanel(p); });
  expect(box.value).toBe(holds);
  signin.then!();
  await new Promise((r) => setTimeout(r));
  const goes = holds === "I need support for...";
  expect(app.call.mock.calls).toEqual(goes ? [["support_ticket_create", { message: holds }]] : []);
  expect([box.value, openTicket()!.error]).toEqual(goes ? ["", null] : [holds, "This wasn't sent. Press Create ticket to send it."]);
  resetTicket();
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

it("lists all the person's tickets over the one just made; one picked shows its chat, and a half-written answer waits", async () => {
  const { startTicket, sendTicket, resetTicket, openTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  app.call.mockReset();
  document.body.replaceChildren();
  const p = { id: "p1", name: "Site" } as never;
  const draw = () => { const el = ticketPanel(p)!; if (!el.isConnected) document.body.replaceChildren(el); return el; };
  app.render.mockImplementation(draw);
  const url = (n: number) => `https://yoke.is/support/t/#${n}`;
  startTicket(p, "");
  app.call.mockImplementation(async (cmd: string, a: { number: number; link?: string }) => {
    if (cmd === "support_tickets_mine") return { more: true, tickets: [
      { number: 42, subject: "My agents stopped", status: "awaiting_support", updated_at: "2026-12-21T10:00:00Z", url: url(42), signed_in: true },
      { number: 9, subject: "Invoice", status: "resolved", updated_at: "2026-12-01T10:00:00Z", url: url(9), signed_in: false }] };
    const n = cmd === "support_ticket_create" ? 42 : a.number;
    return { number: n, subject: n === 9 ? "Invoice" : "My agents stopped", url: a.link ?? url(n), status: "resolved", messages: [{ role: "user", body: `About ${n}`, created_at: "" }] };
  });
  const sent = sendTicket("My agents stopped");
  signin.then!();
  await sent;
  const press = (words: string) => [...draw().querySelectorAll("button")].find((b) => b.textContent === words)!.click();
  const type = (words: string) => { const b = draw().querySelector("textarea")!; b.value = words; b.dispatchEvent(new Event("input")); };
  type("Yoke 0.1.30, and");
  press("View all your tickets");
  expect(draw().textContent).toContain("Loading your tickets…");
  await vi.waitFor(() => expect(draw().querySelectorAll(".ticket-row")).toHaveLength(2));
  expect(app.call).toHaveBeenCalledWith("support_tickets_mine", { expectedUser: "user_a" });
  const rows = [...draw().querySelectorAll<HTMLButtonElement>(".ticket-row")];
  expect(rows[0].textContent).toMatch(/^#42 My agents stoppedWaiting for support · last change Dec 21, /);
  expect(rows[1].textContent).toMatch(/^#9 InvoiceResolved · last change Dec 1, .* · made without signing in$/);
  expect(draw().textContent).toContain("Only your most recent tickets are shown.");
  rows[1].click();
  expect(draw().querySelector("h3")!.textContent).toBe("Invoice");
  expect(draw().textContent).toContain("Loading this ticket…");
  await vi.waitFor(() => expect(draw().querySelector(".ticket-text")!.textContent).toBe("About 9"));
  expect(app.call).toHaveBeenLastCalledWith("support_ticket_read", { number: 9, link: url(9) });
  expect(draw().textContent).not.toContain("Loading");
  expect(draw().querySelector(".ticket-created")!.textContent).toContain("Ticket #9");
  expect(draw().querySelector("textarea")!.value).toBe("");
  // Back to the first through the list: its half-written answer is still in the box.
  press("View all your tickets");
  await vi.waitFor(() => expect(draw().querySelectorAll(".ticket-row")).toHaveLength(2));
  draw().querySelector<HTMLButtonElement>(".ticket-row")!.click();
  expect(draw().querySelector("textarea")!.value).toBe("Yoke 0.1.30, and");
  // Closing the list gives the open ticket back.
  press("View all your tickets");
  draw().querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  expect(draw().querySelector("textarea")!.value).toBe("Yoke 0.1.30, and");
  expect(openTicket()?.ticket?.number).toBe(42);
  app.render.mockReset();
  resetTicket();
});

it("tells someone signed out to sign in, reads their list once they have, and says why a read failed", async () => {
  const { startTicket, sendTicket, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  app.call.mockReset();
  const p = { id: "p1", name: "Site" } as never;
  startTicket(p, "");
  app.call.mockResolvedValueOnce({ number: 42, subject: "s", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [] });
  const sent = sendTicket("s");
  signin.then!();
  await sent;
  const press = (words: string) => [...ticketPanel(p)!.querySelectorAll("button")].find((b) => b.textContent === words)!.click();
  const says = () => ticketPanel(p)!.querySelector(".ticket-list")!.textContent;
  try {
    signin.who = null;
    app.call.mockClear();
    press("View all your tickets");
    expect(says()).toBe("Sign in to Yoke to see your tickets.Sign in");
    expect(app.call).not.toHaveBeenCalled();
    app.call.mockRejectedValueOnce({ kind: "support", message: "Yoke couldn't reach yoke.is. Check your connection and try again." });
    signin.who = "user_a";
    ticketPanel(p);
    await vi.waitFor(() => expect(says()).toBe("Yoke couldn't reach yoke.is. Check your connection and try again.Try again"));
    app.call.mockResolvedValueOnce({ tickets: [], more: false });
    press("Try again");
    await vi.waitFor(() => expect(says()).toBe("You have no tickets."));
  } finally {
    signin.who = "user_a";
    resetTicket();
  }
});

it("an answer that goes while another ticket is open clears only its own words from the box it left", async () => {
  const { startTicket, sendTicket, resetTicket, showTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  app.call.mockReset();
  const p = { id: "p1", name: "Site" } as never;
  const listed = (number: number) => ({ number, subject: `About ${number}`, status: "resolved", updated_at: "", url: `https://yoke.is/support/t/#${number}`, signed_in: true });
  const read = (number: number) => ({ ...listed(number), messages: [] });
  const box = () => ticketPanel(p)!.querySelector("textarea")!;
  const type = (words: string) => { const b = box(); b.value = words; b.dispatchEvent(new Event("input")); };
  startTicket(p, "");
  app.call.mockResolvedValueOnce(read(42));
  const made = sendTicket("s");
  signin.then!();
  await made;
  for (const [later, left] of [[null, ""], ["One more thing", "One more thing"]] as const) {
    let went!: (v: unknown) => void;
    type("Thanks");
    app.call.mockImplementation((cmd: string, a: { number: number }) =>
      cmd === "support_ticket_send" ? new Promise((r) => { went = r; }) : Promise.resolve(read(a.number)));
    ticketPanel(p)!.querySelector<HTMLButtonElement>(".ticket-send")!.click();
    showTicket(listed(9));
    expect(box().value).toBe("");
    showTicket(listed(42));
    expect(box().value).toBe("Thanks");
    if (later) type(later);
    went(read(42));
    await vi.waitFor(() => expect(box().value).toBe(left));
    await new Promise((r) => setTimeout(r, 0));
    expect(box().value).toBe(left);
  }
  resetTicket();
});

/** Types as a person does: the box tells the panel. */
function type(box: HTMLTextAreaElement, words: string) {
  box.value = words;
  box.dispatchEvent(new Event("input"));
}

it("thanks the person for a selection's ticket, shows what went, keeps an unsent draft, and tells failure apart", async () => {
  const { startTicket, reportSelection, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  app.call.mockReset();
  const p = { id: "p1", name: "Site" } as never;
  const picture = "data:image/png;base64,aGk=";
  const context = '[Selected in Yoke]\nBoard\n{"kind":"region","text":"Save is greyed out"}\n[End of selection]';
  startTicket(p, "I need support for...");
  type(ticketPanel(p)!.querySelector("textarea")!, "My half-written words");
  reportSelection(p, { context, picture });
  const top = () => ticketPanel(p)!.querySelector<HTMLElement>(".ticket-top")!;
  const button = (name: string) => [...ticketPanel(p)!.querySelectorAll("button")].find((b) => b.textContent === name);
  const compose = () => ticketPanel(p)!.querySelector<HTMLElement>(".ticket-compose")!;
  expect(top().textContent).toContain("once you're signed in");
  expect([compose().hidden, top().querySelector("img")!.getAttribute("src")]).toEqual([true, picture]);
  app.call.mockRejectedValueOnce({ kind: "support", message: "Yoke couldn't reach yoke.is." });
  signin.then!();
  await vi.waitFor(() => expect(top().querySelector('[role="alert"]')?.textContent).toBe("Not sent. Yoke couldn't reach yoke.is."));
  expect(top().textContent).not.toContain("Thank you");
  const made = { number: 42, subject: "About", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [{ role: "user", body: "About", created_at: "" }] };
  let answer!: (v: unknown) => void;
  app.call.mockReturnValueOnce(new Promise((r) => { answer = r; }));
  button("Try again")!.click();
  signin.then!();
  await vi.waitFor(() => expect(button("Sending…")!.disabled).toBe(true));
  answer(made);
  await vi.waitFor(() => expect(top().textContent).toContain("Thank you. Yoke's support team has this picture and the text of what you selected."));
  expect(top().querySelector(".ticket-created")!.textContent).toContain("Created ticket #42");
  const box = compose().querySelector("textarea")!;
  expect([compose().hidden, box.value, box.placeholder]).toEqual([false, "My half-written words", "Add a comment (optional)"]);
  // Those words are for that ticket now, and wait with it. Create ticket after one that didn't go: words
  // typed before it are still there.
  reportSelection(p, { context, picture });
  expect(compose().querySelector("textarea")!.value).toBe("");
  startTicket(p, "I need support for...");
  expect(compose().querySelector("textarea")!.value).toBe("I need support for...");
  type(compose().querySelector("textarea")!, "My half-written words");
  reportSelection(p, { context, picture });
  ticketPanel(p);
  startTicket(p, "I need support for...");
  expect([compose().hidden, compose().querySelector("textarea")!.value]).toEqual([false, "My half-written words"]);
  reportSelection(p, { context, picture });
  app.call.mockResolvedValueOnce(made);
  signin.then!();
  await vi.waitFor(() => expect(button("View all your tickets")).toBeTruthy());
  // An answer half written there waits with that ticket when another selection's takes the panel.
  type(compose().querySelector("textarea")!, "One more thing");
  app.call.mockResolvedValueOnce({ ...made, number: 43, url: "https://yoke.is/support/t/#cd" });
  reportSelection(p, { context, picture });
  expect(compose().querySelector("textarea")!.value).toBe("");
  signin.then!();
  await vi.waitFor(() => expect(top().textContent).toContain("Created ticket #43"));
  app.call.mockImplementation(async (cmd: string) => cmd === "support_tickets_mine" ? { tickets: [{ number: 42, subject: "About", status: "awaiting_support", updated_at: "", url: made.url, signed_in: true }], more: false } : made);
  button("View all your tickets")!.click();
  await vi.waitFor(() => expect(ticketPanel(p)!.querySelector(".ticket-row")).not.toBeNull());
  ticketPanel(p)!.querySelector<HTMLButtonElement>(".ticket-row")!.click();
  expect(ticketPanel(p)!.querySelector("textarea")!.value).toBe("One more thing");
  resetTicket();
});

it("doesn't offer to send again a selection's ticket that was made but not kept, and says when the picture didn't go", async () => {
  const { reportSelection, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  app.call.mockReset();
  const p = { id: "p1", name: "Site" } as never;
  const s = { context: "", picture: "data:image/png;base64,aGk=" };
  const said = "Yoke made the ticket but couldn't save its link on this Mac.";
  app.call.mockRejectedValueOnce({ kind: "support-made", message: said });
  reportSelection(p, s);
  signin.then!();
  await vi.waitFor(() => expect(ticketPanel(p)!.querySelector('[role="alert"]')!.textContent).toBe(said));
  expect([...ticketPanel(p)!.querySelectorAll(".ticket-top button")].map((b) => b.textContent)).toEqual(["View all your tickets"]);
  app.call.mockResolvedValueOnce({ number: 43, subject: "About", url: "https://yoke.is/support/t/#ab", status: "awaiting_support", messages: [], picture_dropped: true });
  reportSelection(p, s);
  signin.then!();
  await vi.waitFor(() => expect(ticketPanel(p)!.querySelector(".ticket-thanks")!.textContent).toContain("but not the picture"));
  expect(ticketPanel(p)!.querySelector(".ticket-picture")).toBeNull();
  resetTicket();
});

it("closing the panel throws its draft away, also where nothing redraws it before the next one", async () => {
  const { reportSelection, resetTicket } = await import("../supportTicket");
  const { ticketPanel } = await import("./ticketPanel");
  resetTicket();
  const p = { id: "p1", name: "Site" } as never;
  const s = { context: "", picture: "data:image/png;base64,aGk=" };
  reportSelection(p, s);
  const panel = ticketPanel(p)!;
  type(panel.querySelector("textarea")!, "zqxv");
  panel.querySelector<HTMLButtonElement>(".side-panel-close")!.click();
  reportSelection(p, s);
  expect(ticketPanel(p)!.querySelector("textarea")!.value).toBe("");
  resetTicket();
});
