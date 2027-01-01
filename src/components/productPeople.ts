import { Check, Link, Mail } from "lucide";
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { writeClipboard } from "./copyButton";
import { icon } from "./icons";
import { linkLine, type Product, type ProductLink } from "./shippedLogic";

/** A private product's links while its panel is open, and the form that makes one: copied, or sent
 *  by email. */
export interface People {
  /** Undefined while they're read, null when they couldn't be. */
  links?: ProductLink[] | null;
  /** The open form's field, the same one across redraws, and which way in it makes. */
  field?: HTMLInputElement;
  way?: Way;
  /** A link that was made but didn't reach the clipboard. It's shown nowhere, so the next press copies it. */
  uncopied?: { name: string; url: string };
  /** "make" or "email", or the id of the link being removed. */
  busy?: string;
  error?: string;
  note?: string;
}

type Way = "email" | "link";

/** The button for a way in and the field it opens hand focus to each other (dom.ts keepingFocus). */
const opener = (way: Way) => `shipped-people:${way}`;

const said = (e: unknown, otherwise: string) => (e as { message?: string } | null)?.message || otherwise;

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
  s.busy = "make";
  s.error = s.note = undefined;
  const link = s.uncopied?.name === name ? s.uncopied.url : call<string>("product_link_make", { id: pr.id, name });
  let written: Promise<void>;
  try { written = writeClipboard(link); } catch (e) { written = Promise.reject(e); }
  written.catch(() => {});
  render();
  void (async () => {
    try {
      s.uncopied = { name, url: await link };
      await written;
      s.uncopied = s.field = undefined;
      s.note = `Link for ${name} copied.`;
    } catch (e) {
      const made = s.uncopied?.name === name;
      // Closed meanwhile, the form comes back: its button is what copies the link.
      if (made) s.field ??= field;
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
  s.error = s.note = undefined;
  render();
  try {
    await call("product_link_email", { id: pr.id, name: pr.name, email });
    s.field = undefined;
    s.note = `The message to ${email} is open in your mail app. Send it from there.`;
  } catch (e) { s.error = said(e, "The invite wasn't made. Try again in a minute."); }
  await readLinks(pr, s);
}

async function remove(pr: Product, s: People, link: string) {
  s.busy = link;
  // It may be the one removed.
  s.error = s.note = s.uncopied = undefined;
  render();
  try { await call("product_link_remove", { id: pr.id, link }); }
  catch (e) { s.error = said(e, "The link wasn't removed. Try again in a minute."); }
  await readLinks(pr, s);
}

function addForm(pr: Product, s: People, field: HTMLInputElement): HTMLElement {
  field.readOnly = !!s.busy;
  const email = s.way === "email";
  const go = h("button", { type: "submit", class: "btn link-action" },
    ...(email ? [icon(Mail, 14), s.busy === "email" ? "Opening…" : "Write email"] : [icon(Link, 14), s.busy === "make" ? "Copying…" : "Copy link"]));
  go.disabled = !!s.busy;
  const form = h("form", { class: "shipped-add" },
    h("div", { class: "row" }, field, focusKeyed(go, "shipped-people:go", opener(email ? "email" : "link"))),
    h("div", { class: "row" }, h("span", { class: "shipped-hint" }, email ? "Its link works once, for 7 days." : "Works once, for 7 days."), focusKeyed(button("Cancel", () => closeForm(s), "link"), "shipped-people:cancel", opener(email ? "email" : "link"))));
  form.addEventListener("submit", (e) => { e.preventDefault(); if (email) void invite(pr, s, field); else copyLink(pr, s, field); });
  return form;
}

function openForm(s: People, way: Way) {
  const field = focusKeyed(way === "email"
    ? h("input", { type: "email", "aria-label": "Their email address", placeholder: "name@example.com", maxlength: "254", autocomplete: "off" })
    : h("input", { "aria-label": "Who is it for?", placeholder: "Who is it for?", maxlength: "60", autocomplete: "off" }), opener(way));
  field.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); closeForm(s); } });
  s.field = field;
  s.way = way;
  s.error = s.note = undefined;
  render();
  field.focus();
}

function closeForm(s: People) {
  s.field = s.uncopied = s.error = undefined;
  render();
}

/** Who can open the private `pr`: the project's members (only its owner and Admins when it is Admins
 *  only), always, and anyone let in by an email or a secret link, each with Remove. */
export function productPeople(pr: Product, s: People): HTMLElement | null {
  if (s.links === undefined) return null;
  const retry = () => { s.links = s.error = undefined; render(); void readLinks(pr, s); };
  const row = (l: ProductLink) => {
    const b = focusKeyed(button(s.busy === l.id ? "Removing…" : "Remove", () => void remove(pr, s, l.id), "link"), `shipped-people:${l.id}`, opener("link"));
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
