import { Check, Link, Mail } from "lucide";
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { spelled } from "../spelledName";
import { askFirst } from "./askPublic";
import { writeClipboard } from "./copyButton";
import { icon } from "./icons";
import { day, letsIn, linkLine, peopleIn, type LinkPerson, type Product, type ProductLink } from "./shippedLogic";

/** A private product's links while its panel is open, and the form that makes one: copied, or sent
 *  by email. */
export interface People {
  /** Undefined while they're read, null when they couldn't be. */
  links?: ProductLink[] | null;
  /** The open form's field, the same one across redraws, and which way in it makes. */
  field?: HTMLInputElement;
  way?: Way;
  /** A link that was made but didn't reach the clipboard. It's shown nowhere, so the next press copies it. */
  uncopied?: { name: string; way?: Way; url: string };
  /** "make" or "email", or the control whose change is on its way: an id of a link or person, or `close:` and a link's. */
  busy?: string;
  /** The control, named as in `busy`, whose question is open. */
  asking?: string;
  error?: string;
  note?: string;
}

/** "shared" is a secret link for several people, picked in the form "link" opens. */
type Way = "email" | "link" | "shared";

/** The button for a way in and the field it opens hand focus to each other (dom.ts keepingFocus). */
const opener = (way: Way) => `shipped-people:${way === "email" ? way : "link"}`;

const said = (e: unknown, otherwise: string) => (e as { message?: string } | null)?.message || otherwise;

const openers = [opener("link"), opener("email")];

/** Ask the relay who has a link, after a change too, whether or not it went through. */
export async function readLinks(pr: Product, s: People) {
  try { s.links = await call<ProductLink[] | null>("product_links", { id: pr.id }); }
  catch { s.links = null; }
  s.busy = undefined;
  render();
}

/** Make a link for whoever the field names and copy it. The webview refuses a clipboard write that
 *  starts after an await, so it starts here, in the press, and waits for the link. */
function copyLink(pr: Product, s: People, field: HTMLInputElement) {
  const name = field.value.trim();
  if (!name) return field.focus();
  const way = s.way;
  const again = () => (s.uncopied?.name === name && s.uncopied.way === way ? s.uncopied.url : undefined);
  s.busy = "make";
  s.error = s.note = s.asking = undefined;
  const link = again() ?? call<string>("product_link_make", { id: pr.id, name, shared: way === "shared" });
  let written: Promise<void>;
  try { written = writeClipboard(link); } catch (e) { written = Promise.reject(e); }
  written.catch(() => {});
  render();
  void (async () => {
    try {
      s.uncopied = { name, way, url: await link };
      await written;
      s.uncopied = s.field = undefined;
      s.note = `Link for ${name} copied.`;
    } catch (e) {
      const made = !!again();
      // Closed meanwhile, the form comes back: its button is what copies the link.
      if (made && !s.field) { s.field = field; s.way = way; }
      s.error = made ? "The link is made but wasn't copied. Press Copy link again." : said(e, "The link wasn't made. Try again in a minute.");
    }
    await readLinks(pr, s);
  })();
}

/** Open a message to the address in the field, with a link of its own in it, for the person to send. */
async function invite(pr: Product, s: People, field: HTMLInputElement) {
  const email = field.value.trim();
  if (!email) return field.focus();
  s.busy = "email";
  s.error = s.note = s.asking = undefined;
  render();
  try {
    await call("product_link_email", { id: pr.id, name: pr.name, email });
    s.field = undefined;
    s.note = `The message to ${email} is open in your mail app. Send it from there.`;
  } catch (e) { s.error = said(e, "The invite wasn't made. Try again in a minute."); }
  await readLinks(pr, s);
}

/** Send a change to a link, or to someone in by it, from the control `busy` names. */
async function change(pr: Product, s: People, busy: string, cmd: string, args: { link: string; person?: string }, note?: string) {
  s.busy = busy;
  // It may be the link removed or closed.
  s.error = s.note = s.asking = s.uncopied = undefined;
  render();
  try {
    await call(cmd, { id: pr.id, ...args });
    s.note = note;
  } catch (e) { s.error = said(e, cmd === "product_link_remove" ? "The link wasn't removed. Try again in a minute." : "Couldn't confirm the change. Try again in a minute."); }
  await readLinks(pr, s);
}

/** A control that says what it does and asks before it does it: its button and, once pressed, its question. */
function asks(s: People, key: string, face: string, doing: string, label: string, says: (Node | string)[], yes: string, act: () => void) {
  const at = `shipped-people:${key}`;
  const b = focusKeyed(button(s.busy === key ? doing : face, () => { s.asking = key; s.error = s.note = undefined; render(); }, "link"), at, `${at}:cancel`, ...openers);
  b.disabled = !!s.busy;
  b.setAttribute("aria-label", label);
  return { b, question: s.asking !== key ? null : askFirst("ask-link", `${label}?`, says, yes, at, at, openers, (go) => {
    if (go) return act();
    s.asking = undefined;
    render();
  }) };
}

/** Someone in by link `l`. Their name is only what they call themselves, so it is shown as text and never read as anything else. */
function personRow(pr: Product, s: People, l: ProductLink, p: LinkPerson): HTMLElement {
  const name = spelled(p.name ?? "") || "Name unavailable";
  const { b, question } = asks(s, p.id, "Remove", "Removing…", `Remove ${name}, in since ${day(p.at)}`, [
    h("bdi", {}, name), " loses the access this link gave. No link for several people lets them open this page again until you take it down. A link for one person does.",
    letsIn(l) ? " They could come back with another Yoke account while this link is open, so press Stop new people too." : "",
  ], "Remove", () => void change(pr, s, p.id, "product_link_person_remove", { link: l.id, person: p.id }, `Removed ${name}.`));
  return h("li", {}, h("span", {}, h("bdi", {}, name), ` · ${day(p.at)}`), question ?? b);
}

/** A link for several people: who is in by it, how many places are left, and what ends which access. */
function sharedRow(pr: Product, s: People, l: ProductLink): HTMLElement {
  const name = l.name ?? "the unnamed link", people = l.people ?? [], one = people.length === 1;
  const stop = asks(s, `close:${l.id}`, "Stop new people", "Stopping…", `Stop new people on ${name}`, [
    "After this, nobody new can come in by this link. It can't be opened again, but you can make another. ",
    people.length ? `The ${peopleIn(l)} already in ${one ? "keeps" : "keep"} access.` : "Nobody is in by it, so it leaves this list.",
  ], "Stop new people", () => void change(pr, s, `close:${l.id}`, "product_link_close", { link: l.id }, "Nobody new can use that link now."));
  const remove = asks(s, l.id, "Remove link", "Removing…", `Remove the link ${name}`, [
    "This ends the link for everyone. ",
    people.length ? `The ${peopleIn(l)} who came in by it ${one ? "loses" : "lose"} access too. Project members keep theirs. To let someone back in, send them a new link.` : "Nobody is in by it.",
  ], "Remove link", () => void change(pr, s, l.id, "product_link_remove", { link: l.id }));
  return h("li", { class: "shipped-shared" },
    h("span", {}, linkLine(l)),
    people.length ? h("ul", { "aria-label": `People in by ${name}` }, ...people.map((p) => personRow(pr, s, l, p))) : null,
    people.length ? h("p", { class: "shipped-hint" }, "People choose their own names, so a name is no proof of who someone is.") : null,
    stop.question ?? remove.question ?? h("div", { class: "row" }, letsIn(l) ? stop.b : null, remove.b));
}

const KINDS: [Way, string][] = [["link", "One person"], ["shared", "Several people"]];
const HINTS: Record<Way, string> = {
  email: "Its link works once, for 7 days.",
  link: "Works once, for 7 days.",
  shared: "Lets in up to 25 people, for 7 days. Anyone who gets hold of it can take a place. You'll see the name on each person's Yoke account.",
};

/** What the form asks for, which changes with who a secret link is for. */
function nameField(field: HTMLInputElement, way: Way) {
  field.placeholder = way === "shared" ? "What do you call it?" : "Who is it for?";
  field.setAttribute("aria-label", field.placeholder);
}

function addForm(pr: Product, s: People, field: HTMLInputElement): HTMLElement {
  field.readOnly = !!s.busy;
  const email = s.way === "email";
  const go = h("button", { type: "submit", class: "btn link-action" },
    ...(email ? [icon(Mail, 14), s.busy === "email" ? "Opening…" : "Write email"] : [icon(Link, 14), s.busy === "make" ? "Copying…" : "Copy link"]));
  go.disabled = !!s.busy;
  const kind = ([way, face]: [Way, string]) => {
    const b = focusKeyed(button(face, () => { s.way = way; nameField(field, way); render(); }, ""), `shipped-people:kind:${way}`, opener("link"));
    b.disabled = !!s.busy;
    b.setAttribute("aria-pressed", String(s.way === way));
    return b;
  };
  const form = h("form", { class: "shipped-add" },
    email ? null : h("div", { class: "modes shipped-kind", role: "group", "aria-label": "How many people?" }, ...KINDS.map(kind)),
    h("div", { class: "row" }, field, focusKeyed(go, "shipped-people:go", opener(email ? "email" : "link"))),
    h("div", { class: "row" }, h("span", { class: "shipped-hint" }, HINTS[s.way ?? "link"]), focusKeyed(button("Cancel", () => closeForm(s), "link"), "shipped-people:cancel", opener(email ? "email" : "link"))));
  form.addEventListener("submit", (e) => { e.preventDefault(); if (email) void invite(pr, s, field); else copyLink(pr, s, field); });
  return form;
}

function openForm(s: People, way: Way) {
  const field = focusKeyed(way === "email"
    ? h("input", { type: "email", "aria-label": "Their email address", placeholder: "name@example.com", maxlength: "254", autocomplete: "off" })
    : h("input", { maxlength: "60", autocomplete: "off" }), opener(way));
  if (way !== "email") nameField(field, way);
  field.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); closeForm(s); } });
  s.field = field;
  s.way = way;
  s.error = s.note = s.asking = undefined;
  render();
  field.focus();
}

function closeForm(s: People) {
  s.field = s.uncopied = s.error = undefined;
  render();
}

/** Who can open the private `pr`: the project's members (only its owner and Admins when it is Admins
 *  only), always, and anyone let in by an email or a secret link, each with Remove. A link for several
 *  people names who is in by it. */
export function productPeople(pr: Product, s: People): HTMLElement | null {
  if (s.links === undefined) return null;
  const retry = () => { s.links = s.error = undefined; render(); void readLinks(pr, s); };
  const row = (l: ProductLink) => {
    if (l.people) return sharedRow(pr, s, l);
    const b = focusKeyed(button(s.busy === l.id ? "Removing…" : "Remove", () => void change(pr, s, l.id, "product_link_remove", { link: l.id }), "link"), `shipped-people:${l.id}`, opener("link"));
    b.disabled = !!s.busy;
    b.setAttribute("aria-label", l.name ? `Remove the link for ${l.name}` : "Remove the unnamed link");
    return h("li", {}, h("span", {}, linkLine(l)), b);
  };
  const way = (kind: Way, face: Parameters<typeof icon>[0], label: string) => focusKeyed(button([icon(face, 14), label], () => openForm(s, kind), "btn shipped-way"), opener(kind));
  return h("div", { class: "shipped-people", role: "group", "aria-label": "Who can open it" },
    h("p", { class: "shipped-members" }, icon(Check, 14), pr.admins_only ? "The project's owner and Admins, signed in" : "Project members, signed in"),
    s.links === null
      ? h("p", {}, h("span", { role: "alert" }, "Couldn't read this product's links."), " ", focusKeyed(button("Try again", retry, "link"), "shipped-people:retry", "shipped-panel:close"))
      : s.links.length ? h("ul", { "aria-label": "Links" }, ...s.links.map(row)) : null,
    s.error ? h("p", { role: "alert" }, s.error) : null,
    s.field
      ? addForm(pr, s, s.field)
      : h("div", { class: "row" }, way("email", Mail, "Invite by email"), way("link", Link, "Secret link")),
    s.note && !s.field ? h("p", { class: "shipped-hint", role: "status" }, s.note) : null);
}
