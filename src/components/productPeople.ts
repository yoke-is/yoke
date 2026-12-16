import { Link } from "lucide";
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { writeClipboard } from "./copyButton";
import { icon } from "./icons";
import { linkLine, type Product, type ProductLink } from "./shippedLogic";

/** A private product's links while its panel is open, and the form that makes one. */
export interface People {
  /** Undefined while they're read, null when they couldn't be. */
  links?: ProductLink[] | null;
  /** The open form's field, the same one across redraws. */
  field?: HTMLInputElement;
  /** A link that was made but didn't reach the clipboard. It's shown nowhere, so the next press copies it. */
  uncopied?: { name: string; url: string };
  /** "make", or the id of the link being removed. */
  busy?: string;
  error?: string;
  note?: string;
}

/** Add people and the field it opens hand focus to each other (dom.ts keepingFocus). */
const ADD = "shipped-people:add";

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
  const copy = h("button", { type: "submit", class: "btn link-action" }, icon(Link, 14), s.busy === "make" ? "Copying…" : "Copy link");
  copy.disabled = !!s.busy;
  const form = h("form", { class: "shipped-add" },
    h("div", { class: "row" }, field, focusKeyed(copy, "shipped-people:copy", ADD)),
    h("div", { class: "row" }, h("span", { class: "shipped-hint" }, "Works once, for 7 days."), focusKeyed(button("Cancel", () => closeForm(s), "link"), "shipped-people:cancel", ADD)));
  form.addEventListener("submit", (e) => { e.preventDefault(); copyLink(pr, s, field); });
  return form;
}

function openForm(s: People) {
  const field = focusKeyed(h("input", { "aria-label": "Who is it for?", placeholder: "Who is it for?", maxlength: "60", autocomplete: "off" }), ADD);
  field.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); closeForm(s); } });
  s.field = field;
  s.error = s.note = undefined;
  render();
  field.focus();
}

function closeForm(s: People) {
  s.field = s.uncopied = s.error = undefined;
  render();
}

/** Who has a link to `pr`, each with Remove, and Add people. */
export function productPeople(pr: Product, s: People): HTMLElement | null {
  if (s.links === undefined) return null;
  const retry = () => { s.links = s.error = undefined; render(); void readLinks(pr, s); };
  const row = (l: ProductLink) => {
    const b = focusKeyed(button(s.busy === l.id ? "Removing…" : "Remove", () => void remove(pr, s, l.id), "link"), `shipped-people:${l.id}`, ADD);
    b.disabled = !!s.busy;
    b.setAttribute("aria-label", l.name ? `Remove the link for ${l.name}` : "Remove the unnamed link");
    return h("li", {}, h("span", {}, linkLine(l)), b);
  };
  return h("div", { class: "shipped-people" },
    s.links === null
      ? h("p", {}, h("span", { role: "alert" }, "Couldn't read this product's links."), " ", focusKeyed(button("Try again", retry, "link"), "shipped-people:retry", "shipped-panel:close"))
      : s.links.length ? h("ul", { "aria-label": "Links" }, ...s.links.map(row)) : null,
    s.error ? h("p", { role: "alert" }, s.error) : null,
    s.field
      ? addForm(pr, s, s.field)
      : h("div", { class: "row" }, focusKeyed(button("Add people", () => openForm(s), "btn"), ADD), s.note ? h("span", { class: "shipped-hint", role: "status" }, s.note) : null));
}
