// Help's side of the chat: opening Help from the sidebar, Help's name with its life-buoy, and the card that asks to
// file the ticket a Help reply ended with. The card shows the exact diagnostics that would go (the same
// preview as "Report a problem"), and filing posts to yoke.is/support; Help then answers with the link.
import { LifeBuoy } from "lucide";
import { call, render, selectedProject, setMode, setView } from "../app";
import { helpLine, record, startHelp } from "../chat";
import { button, h } from "../dom";
import { ASK_ANYTHING, GREETING, GUEST_DM, guestDmIn, HELP, readyHelpOffers, type Ticket } from "../help";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import type { Turn } from "../thread";
import { icon } from "./icons";
import { EMAIL_KEY, errorText } from "./reportProblem";

type Preview = { diagnostics: string };
type Card = { email: HTMLInputElement; include: boolean; preview: Preview | null | "failed"; sending: boolean; error: string };
const cards = new Map<string, Card>();

/** Help's name in the thread, with its own avatar. */
export const helpName = () => h("b", { class: "help-name" }, icon(LifeBuoy, 14), HELP);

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
  line.split(/(@DROdio\b)/).filter(Boolean).map((part) => (part === "@DROdio" ? h("span", { class: "mention person-mention" }, part) : part));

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

async function file(p: Project, t: Turn, ticket: Ticket, c: Card) {
  if (c.sending) return;
  c.sending = true;
  c.error = "";
  render();
  const diagnostics = c.include && c.preview && c.preview !== "failed" ? c.preview.diagnostics : null;
  try {
    const url = await call<string>("report_send", { report: { email: c.email.value.trim(), subject: ticket.subject, message: ticket.summary, diagnostics } });
    localStorage.setItem(EMAIL_KEY, c.email.value.trim());
    await record(p, helpLine(t.id, `Filed. Your ticket is at ${url}. The Yoke team replies by email and on that page.`));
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
