// Help's side of the chat: opening Help from the sidebar, Help's name with its life-buoy, and the card that asks to
// file the ticket a Help reply ended with. The card shows the exact diagnostics that would go (the same
// preview as "Report a problem"), and filing posts to yoke.is/support; Help then says so in the chat, and
// the ticket's link shows under it on this Mac alone.
import { LifeBuoy } from "lucide";
import { call, render, selectedProject, setMode, setView } from "../app";
import { helpLine, record, startHelp } from "../chat";
import { button, h } from "../dom";
import { ASK_ANYTHING, GREETING, GUEST_DM, guestDmIn, HELP, readyHelpOffers, ticketIn, type Ticket } from "../help";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import type { Turn } from "../thread";
import { icon } from "./icons";
import { link } from "./markdownView";
import { droppedText, EMAIL_KEY, errorText, type Sent } from "./reportProblem";

type Preview = { diagnostics: string };
type Card = { email: HTMLInputElement; include: boolean; preview: Preview | null | "failed"; sending: boolean; error: string };
const cards = new Map<string, Card>();

/** Help's picture in the thread. */
export const helpFace = () => h("span", { class: "kind", title: HELP, "aria-hidden": "true" }, icon(LifeBuoy, 22));

/** Ask Help in the selected project's chat: from the sidebar. */
export function openHelp() {
  // Help answers in the chat, so bring it into view from the board or a form.
  setMode({ kind: "view" });
  setView("chat");
  void startHelp(selectedProject());
}

/** Whether `text` is Help's greeting, which `helpOffers` follows. */
export const isGreeting = (text: string) => text.trim() === GREETING;

/** "@DROdio" in an offer's words as a pill; the rest as text. */
const withPills = (line: string): (string | Node)[] =>
  line.split(/(@DROdio\b)/).filter(Boolean).map((part) => (part === "@DROdio" ? h("span", { class: "mention person-mention" }, h("span", { class: "person-name" }, h("span", { class: "mention-at" }, "@"), "DROdio")) : part));

/** Under Help's greeting: what to try, with a button for each offer whose piece works. */
export function helpOffers(p: Project): HTMLElement {
  const offers = readyHelpOffers().flatMap((o) => {
    const guest = o.key === "dm" && isGuestIn(p.id);
    const open = guest ? guestDmIn(p) : () => o.open(p, o.prefill);
    return open ? [h("li", { "data-offer": o.key }, ...withPills(guest ? GUEST_DM : o.line), " ", button(o.button, open, "btn help-offer"))] : [];
  });
  return h("div", { class: "help-offers" }, h("p", {}, "Try:"), h("ul", {}, h("li", {}, ASK_ANYTHING), ...offers));
}

function card(id: string): Card {
  let c = cards.get(id);
  if (!c) {
    // Built once, so a render while the user types keeps the text and the focus.
    const email = h("input", { name: "email", type: "email", autocomplete: "email", maxlength: "254", "aria-label": "Your email" });
    email.value = globalThis.localStorage?.getItem(EMAIL_KEY) ?? "";
    cards.set(id, (c = { email, include: true, preview: null, sending: false, error: "" }));
    void call<Preview>("report_preview").then(
      (p) => ((c!.preview = p), render()),
      () => ((c!.preview = "failed"), render()),
    );
  }
  return c;
}

/** What Help says in the chat once a ticket is filed. Everyone in the project reads it, and the link
 *  lets whoever has it answer as the person who filed, so it is never part of this. That the diagnostics
 *  weren't kept may follow it. */
const FILED = "Filed. The Yoke team replies by email and on the ticket's page.";

/** The links of the tickets filed on this Mac, by the message to Help each is under: `links` as saved,
 *  `unsaved` those a read didn't have. `landed` is the newest read `links` came from. */
const tickets = { links: {} as Record<string, string[]>, unsaved: {} as Record<string, string[]>, state: "unread" as "unread" | "reading" | "read" | "failed", reads: 0, landed: 0, version: 0 };

/** Changes whenever a ticket's link line would. */
export const helpTicketsVersion = () => tickets.version;

async function readTickets() {
  tickets.state = "reading";
  const n = ++tickets.reads;
  const links = await call<Record<string, string[]> | null>("help_tickets").then((all) => all ?? {}, () => null);
  // A later read has what this one has, and any ticket filed since; one that hasn't landed may yet fail.
  if (n < tickets.landed) return;
  if (links) {
    tickets.links = links;
    tickets.landed = n;
  }
  tickets.state = links ? "read" : "failed";
  tickets.version++;
}

const saidFiled = (t: Turn) => t.replies.some((r) => r.from === HELP && r.text.startsWith(FILED));
/** The links under `t` that no read has had. One whose own read failed may be in a later one. */
const unsavedOf = (t: Turn) => (tickets.unsaved[t.id] ?? []).filter((url) => !tickets.links[t.id]?.includes(url));
const linksOf = (t: Turn) => [...(tickets.links[t.id] ?? []), ...unsavedOf(t)];

/** Whether the ticket `t` offers was filed though Help's line saying so is missing (it couldn't be
 *  saved), so its card isn't shown again. */
export const filedUnsaid = (t: Turn): boolean => !saidFiled(t) && linksOf(t).length > 0;

/** Under the message whose ticket was filed: the ticket's link, for the person who filed it. */
export function helpTicket(t: Turn): HTMLElement | null {
  // The line saying so may not have been saved, so an offered ticket's link is looked for too.
  const filed = saidFiled(t);
  if (!filed && !t.replies.some((r) => ticketIn(r.text))) return null;
  if (tickets.state === "unread") void readTickets().then(render);
  const links = linksOf(t);
  if (!links.length) {
    if (!filed || tickets.state === "unread" || tickets.state === "reading") return null;
    return h("p", { class: "help-ticket", "data-ticket": t.id }, `${tickets.state === "failed" ? "Yoke couldn't read this ticket's link on this Mac." : "This Mac doesn't have this ticket's link."} It's in the email about the ticket.`);
  }
  return h(
    "p",
    { class: "help-ticket", "data-ticket": t.id },
    ...links.flatMap((url, n) => [link(url, [links.length > 1 ? `Open ticket ${n + 1}` : "Open your ticket"]), ". "]),
    "Only you see this link here. Anyone you give it to can read the ticket and answer as you.",
    unsavedOf(t).length ? " Yoke couldn't save this link on this Mac: it's in the email about the ticket too." : null,
  );
}

async function file(p: Project, t: Turn, ticket: Ticket, c: Card) {
  if (c.sending) return;
  c.sending = true;
  c.error = "";
  render();
  const diagnostics = c.include && c.preview && c.preview !== "failed" ? c.preview.diagnostics : null;
  try {
    const sent = await call<Sent>("report_send", { report: { email: c.email.value.trim(), subject: ticket.subject, message: ticket.summary, diagnostics }, help: t.id });
    localStorage.setItem(EMAIL_KEY, c.email.value.trim());
    await readTickets();
    if (!tickets.links[t.id]?.includes(sent.url)) (tickets.unsaved[t.id] ??= []).push(sent.url);
    await record(p, helpLine(t.id, FILED + droppedText(sent)));
  } catch (e) {
    c.error = errorText(e);
  }
  c.sending = false;
  render();
}

/** Put each card's email field in its place under `root`. The card is made ahead of going on the
 *  page, and the field, kept across redraws, stays with the card on the page until then. */
export function placeHelpEmails(root: Element) {
  for (const field of root.querySelectorAll<HTMLElement>("[data-help-email]")) {
    const { email } = card(field.dataset.helpEmail!);
    if (email.parentNode !== field) field.append(email);
  }
}

/** "File this ticket?" under the Help reply that asked for one; `placeHelpEmails` completes it. */
export function helpCard(p: Project, t: Turn, ticket: Ticket): HTMLElement {
  const c = card(t.id);
  const include = h("input", { type: "checkbox", name: "include" });
  include.checked = c.include;
  include.addEventListener("change", () => ((c.include = include.checked), render()));
  const preview = !c.preview ? "Collecting…" : c.preview === "failed" ? "Couldn't collect diagnostics; the ticket can go without them." : c.include ? c.preview.diagnostics : "(no diagnostics)";
  const notNow = () => void record(p, helpLine(t.id, "OK, not filed. Ask @help again any time."));
  return h(
    "div",
    { class: "help-card report", role: "group", "aria-label": "File this ticket?" },
    h("h3", {}, "File this ticket?"),
    h("p", {}, h("strong", {}, ticket.subject)),
    h("p", { class: "summary" }, ticket.summary),
    h("label", { class: "field", "data-help-email": t.id }, "Your email, for the reply"),
    h("label", { class: "check" }, include, "Attach diagnostics"),
    h("pre", { class: "diagnostics", "aria-label": "Diagnostics that will be sent" }, preview),
    c.error || c.sending ? h("p", { class: `status${c.error ? " error" : ""}`, role: "status" }, c.error || "Filing…") : null,
    h("div", { class: "actions" }, button("Not now", notNow, "btn"), Object.assign(button("File", () => void file(p, t, ticket, c), "btn primary"), { disabled: c.sending })),
  );
}
