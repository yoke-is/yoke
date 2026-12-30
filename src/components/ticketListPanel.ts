// All of the signed-in person's support tickets, wherever they were made, over the ticket they were
// asked for from. One picked here opens in its place; closing the list gives that ticket back.
import { LifeBuoy } from "lucide";
import { button, focusKeyed, h } from "../dom";
import { signedIn } from "../signin";
import { closeTicketList, listError, listOwner, readTickets, showTicket, type ListedTicket, type TicketList } from "../supportTicket";
import { sidePanel } from "./sidePanel";
import { statusWords, ticketTime } from "./ticketWords";

function row(t: ListedTicket): HTMLElement {
  const when = ticketTime(t.updated_at);
  return h("li", {}, focusKeyed(button([
    h("span", { class: "ticket-row-name" }, h("span", { class: "muted" }, `#${t.number} `), t.subject),
    h("span", { class: `ticket-row-state${t.status === "awaiting_user" ? " answered" : ""}` }, statusWords(t.status)),
    h("span", { class: "muted" }, when ? ` · last change ${when}` : "", t.signed_in ? "" : " · made without signing in"),
  ], () => showTicket(t), "ticket-row"), `ticket:row:${t.number}`));
}

function body(l: TicketList): (HTMLElement | null)[] {
  const say = (words: string) => h("p", { class: "note", role: "status" }, words);
  if (!listOwner()) return [say("Sign in to Yoke to see your tickets."),
    button("Sign in", () => signedIn("See your tickets", () => void readTickets()), "btn primary ticket-list-act")];
  const error = listError(l);
  if (error) return [h("p", { class: "ticket-error", role: "alert" }, error), button("Try again", () => void readTickets(), "btn ticket-list-act")];
  if (!l.tickets) return [say("Loading your tickets…")];
  if (!l.tickets.length) return [say("You have no tickets.")];
  return [h("ul", { class: "ticket-rows" }, ...l.tickets.map(row)),
    l.more ? say("Only your most recent tickets are shown.") : null];
}

let drawn: { list: TicketList; panel: HTMLElement; content: HTMLElement; key: string } | null = null;

export function ticketListPanel(l: TicketList): HTMLElement {
  if (drawn?.list !== l) {
    const content = h("div", { class: "ticket-list" });
    const panel = sidePanel({ name: "ticket", label: "Your support tickets", kicker: "Yoke support", icon: LifeBuoy, title: "Your tickets", onClose: closeTicketList }, content);
    panel.classList.add("ticket-list-panel");
    content.tabIndex = -1;
    queueMicrotask(() => { if (content.isConnected) content.focus({ preventScroll: true }); });
    drawn = { list: l, panel, content, key: "" };
  }
  // Drawn again only when it reads differently, so a redraw takes no one's place in it.
  const key = JSON.stringify([l, listOwner(), listError(l)]);
  if (key !== drawn.key) {
    drawn.key = key;
    drawn.content.replaceChildren(...body(l).filter((x) => x !== null));
  }
  return drawn.panel;
}
