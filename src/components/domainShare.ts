// Share's Domain row, for a project on the project server: open it to everyone with a verified
// mailbox at an email domain, at one role, and see and remove the domains it is open to. The core
// asks the relay with the host's sign-in and logs each change (`domains.rs`); a project that isn't
// on the server reads as none, and gets no row.

import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { roleName } from "../roleNames";
import { letIn, ROLES } from "../room";
import { domainHelp, joinedLabel, NOT_SET_UP, removeQuestion, removedNote, typedDomain, type SharingDomain, type SharingDomains } from "../domainShareLogic";

/** Project id → its domains; "off" when it isn't on the server; null while a first read failed. */
const lists = new Map<string, SharingDomains | "off" | null>();
const reading = new Set<string>();
const drafts = new Map<string, string>();
const roles = new Map<string, string>();
/** `project domain` being added or removed. */
const busy = new Set<string>();
/** The domain whose Remove waits for the host's yes, per project. */
const confirming = new Map<string, string>();
const notes = new Map<string, { text: string; alert: boolean }>();

const said = (e: unknown, otherwise: string) => (e as UiError | null)?.message || otherwise;

async function read(id: string) {
  if (reading.has(id)) return;
  reading.add(id);
  try {
    lists.set(id, (await call<SharingDomains | null>("room_domains", { id })) ?? "off");
  } catch (e) {
    // A list already on screen stays; only a first read fails visibly.
    const had = lists.get(id);
    if (!had || had === "off") {
      lists.set(id, null);
      notes.set(id, { text: said(e, "Couldn't read the project's domains."), alert: true });
    }
  } finally {
    reading.delete(id);
  }
  render();
}

async function add(p: Project, typed: string) {
  const domain = typedDomain(typed);
  if (!domain || busy.has(`${p.id} +`)) return;
  busy.add(`${p.id} +`);
  notes.delete(p.id);
  render();
  try {
    const added = await call<SharingDomain>("room_domain_add", { id: p.id, domain: typed.trim(), role: roles.get(p.id) ?? "collaborator" });
    letIn(p.id);
    drafts.delete(p.id);
    notes.set(p.id, { text: `Shared with ${added.domain} as ${roleName(added.role)}.`, alert: false });
  } catch (e) {
    notes.set(p.id, { text: said(e, `Couldn't share with ${domain}.`), alert: true });
  } finally {
    busy.delete(`${p.id} +`);
    void read(p.id);
  }
}

async function remove(p: Project, d: SharingDomain) {
  const key = `${p.id} ${d.domain}`;
  if (busy.has(key)) return;
  busy.add(key);
  confirming.delete(p.id);
  notes.delete(p.id);
  render();
  try {
    const gone = await call<{ domain: string; removed: number }>("room_domain_remove", { id: p.id, domain: d.domain });
    notes.set(p.id, { text: removedNote(gone.domain, gone.removed), alert: false });
  } catch (e) {
    notes.set(p.id, { text: said(e, `Couldn't remove ${d.domain}.`), alert: true });
  } finally {
    busy.delete(key);
    void read(p.id);
  }
}

function form(p: Project): HTMLElement {
  const box = h("input", { type: "text", class: "domain-input", placeholder: "example.com", "aria-label": "Email domain to share with", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
  box.value = drafts.get(p.id) ?? "";
  const pick = h("select", { class: "domain-role", "aria-label": "Domain role" }, ...ROLES.map((r) => h("option", { value: r.role }, r.label))) as HTMLSelectElement;
  pick.value = roles.get(p.id) ?? "collaborator";
  pick.addEventListener("change", () => roles.set(p.id, pick.value));
  const adding = busy.has(`${p.id} +`);
  const go = h("button", { type: "submit", class: "btn primary domain-add", "aria-disabled": String(adding) }, adding ? "Adding…" : "Add");
  const help = h("div", { class: "domain-help" }, domainHelp(box.value));
  box.addEventListener("input", () => {
    drafts.set(p.id, box.value);
    help.textContent = domainHelp(box.value);
  });
  // The box this one replaces is still on screen while a redraw builds it: take its focus.
  if (document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains("domain-input")) queueMicrotask(() => box.isConnected && box.focus());
  const f = h("form", { class: "domain-form" }, box, pick, withContext(go, controlContext("Let in everyone with a verified email at this domain", p)));
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!typedDomain(box.value)) return box.focus();
    void add(p, box.value);
  });
  return h("div", { class: "share-domain" }, f, help);
}

function row(p: Project, d: SharingDomain): HTMLElement {
  const removing = busy.has(`${p.id} ${d.domain}`);
  if (confirming.get(p.id) === d.domain) {
    return h(
      "div",
      { class: "share-person domain-confirm", role: "alertdialog", "aria-label": removeQuestion(d) },
      h("span", { class: "share-person-name" }, removeQuestion(d)),
      withContext(button("Remove", () => void remove(p, d), "link domain-remove-yes"), controlContext(`Remove ${d.domain} and the people who joined through it`, p)),
      button("Keep it", () => (confirming.delete(p.id), render()), "link"),
    );
  }
  const go = button(removing ? "Removing…" : "Remove", () => (confirming.set(p.id, d.domain), notes.delete(p.id), render()), "link domain-remove");
  go.disabled = removing;
  return h(
    "div",
    { class: "share-person domain-row" },
    h("span", { class: "share-person-name" }, d.domain),
    h("span", { class: "share-person-role" }, roleName(d.role)),
    h("span", { class: "share-person-role" }, joinedLabel(d.joined)),
    go,
  );
}

/** The Domain card's body for project `p`, or null when it isn't a project on the server. */
export function domainShare(p: Project): (HTMLElement | null)[] | null {
  if (!lists.has(p.id) && !reading.has(p.id)) void read(p.id);
  const list = lists.get(p.id);
  if (list === undefined || list === "off") return null;
  const note = notes.get(p.id);
  const noted = note ? h("div", { class: "room-note", role: note.alert ? "alert" : "status" }, note.text) : null;
  if (list === null) return [noted, button("Try again", () => (lists.delete(p.id), notes.delete(p.id), void read(p.id)), "link")];
  // The domains it is open to stay listed, so they can still be removed.
  const top = list.not_set_up ? h("div", { class: "room-note domains-not-set-up" }, NOT_SET_UP, " ", button("Check again", () => void read(p.id), "link domains-check")) : form(p);
  return [top, ...list.domains.map((d) => row(p, d)), noted];
}

/** The folded row's title: how many domains project `p` is open to, or that they couldn't be read. */
export function domainsTitle(p: Project): string {
  const list = lists.get(p.id);
  if (list === null) return "Share with a domain: couldn't check";
  return `Share with a domain${list && list !== "off" && list.domains.length ? ` (${list.domains.length})` : ""}`;
}

/** Forget what was read (tests). */
export function forgetDomains() {
  for (const m of [lists, drafts, roles, confirming, notes]) m.clear();
  reading.clear();
  busy.clear();
}
