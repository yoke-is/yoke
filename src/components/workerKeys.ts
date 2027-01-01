import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { DeployEntry } from "./deployHistoryLogic";
import { keyField, type KeyField } from "./keyField";

/** A preview's keys as the Ship tab shows them: names only, since no command answers with a value.
 * `name` and `value` are the form's own fields, kept across redraws so half-typed words and the
 * caret stay; `value` is emptied as soon as a key is saved or the form closes, and `allow` is the drawn
 * form's check of them. `changed` numbers the last change a live Worker doesn't have yet. */
interface State { names?: string[]; loading?: boolean; busy?: string; error?: string; changed?: number; form?: { name: HTMLInputElement; value: KeyField; allow?: () => void } }
const states = new Map<string, State>();
let edits = 0;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const said = (e: unknown, otherwise: string) => (e as { message?: string } | null)?.message || otherwise;

async function load(id: string, s: State) {
  s.loading = true;
  try { s.names = await call<string[]>("worker_keys", { id }); s.error = undefined; }
  catch (e) { s.error = said(e, "Couldn't read this Worker's keys."); }
  finally { s.loading = false; render(); }
}

function close(s: State) {
  s.form?.value.clear();
  s.form = undefined;
}

async function change(s: State, busy: string, ask: () => Promise<string[]>) {
  if (s.busy) return false;
  s.busy = busy;
  s.error = undefined;
  render();
  try { s.names = await ask(); s.changed = ++edits; return true; }
  catch (e) { s.error = said(e, "That didn't go through. Try again."); return false; }
  finally { s.busy = undefined; render(); }
}

/** What to know before a deploy that carries a key: it isn't the key's change alone. */
export const publishes = (app = "the app") => `A deploy builds and publishes ${app} from its files as they are then, agents' unreviewed changes included, with every key saved for it. If you don't know what changed, find out before you deploy.`;

/** A key of preview `id`, which now has `names`, was saved outside its Keys: they list it, and say to deploy again. */
export function keySaved(id: string, names: string[]) {
  const s = states.get(id) ?? {};
  Object.assign(s, { names, changed: ++edits });
  states.set(id, s);
}

/** Deploy preview `id`, or `product` as a new one of project `id`. Once that goes through, its Worker has every key change made before
 *  Deploy was pressed; one made since may have missed it, so its line stays. */
export async function deployWithKeys(id: string, product?: { name: string; folder: string }): Promise<DeployEntry> {
  const before = edits;
  const entry = await call<DeployEntry>("site_deploy", product ? { id, product } : { id });
  const s = states.get(product ? entry.project : id);
  if (entry.ok && s?.changed && s.changed <= before) s.changed = undefined;
  return entry;
}

/** The Keys part of a Worker preview's section: each saved key's name, with Replace and Remove, and
 *  a form to add one. A preview that deploys no Worker now (`deploys` false: signed out, stopped, or a
 *  config that can't be read) shows it only when it has keys, so they can still be removed. */
export function workerKeys(id: string, live: boolean, deploys = true): HTMLElement | null {
  let s = states.get(id);
  if (!s) {
    const fresh: State = s = { loading: true };
    states.set(id, fresh);
    queueMicrotask(() => void load(id, fresh));
  }
  const state = s;
  if (!deploys && !state.names?.length && !state.form && !state.changed) return null;
  const open = (name = "") => {
    close(state);
    state.form = {
      name: h("input", { type: "text", "aria-label": "Key name", placeholder: "API_KEY", autocomplete: "off", spellcheck: "false", autocapitalize: "off", required: "" }),
      value: keyField(() => state.form?.allow?.()),
    };
    state.form.name.value = name;
    state.error = undefined;
    render();
    (name ? state.form.value.el : state.form.name).focus();
  };
  const addKey = `worker-key-add:${id}`;
  const rows = (state.names ?? []).map(name => {
    const replace = focusKeyed(button("Replace", () => open(name), "btn"), `worker-key-replace:${id}:${name}`, addKey);
    replace.setAttribute("aria-label", `Replace ${name}`);
    const remove = focusKeyed(button(state.busy === name ? "Removing…" : "Remove", () => void change(state, name, () => call<string[]>("worker_key_remove", { id, name })), "btn"), `worker-key-remove:${id}:${name}`, addKey);
    remove.setAttribute("aria-label", `Remove ${name}`);
    replace.disabled = remove.disabled = !!state.busy;
    return h("li", {}, h("code", {}, name), replace, remove);
  });
  return h("div", { class: "worker-keys", role: "group", "aria-label": "Keys" },
    h("h4", {}, "Keys"),
    h("p", {}, "For services this Worker calls. A key stays in this Mac's Keychain and goes to the Worker when you deploy. Its code reads it from env by name; visitors never get it unless that code sends it to them."),
    rows.length ? h("ul", {}, ...rows) : null,
    state.changed && live ? h("p", { role: "status" }, `Deploy again to update the live Worker. ${publishes()} Roll back brings back the keys that version had. To shut a key off for good, turn it off where you got it.`) : null,
    state.form ? form(id, state, state.form, addKey)
      : (add => { add.disabled = !!state.busy || !state.names; return add; })(focusKeyed(button("Add a key", () => open(), "btn"), addKey)),
    state.error ? h("p", { role: "alert" }, state.error) : null,
    state.error && !state.names ? button("Try again", () => void load(id, state), "btn") : null);
}

function form(id: string, s: State, fields: NonNullable<State["form"]>, addKey: string): HTMLElement {
  const { name, value } = fields;
  const save = focusKeyed(h("button", { type: "submit", class: "btn" }, s.busy === "save" ? "Saving…" : "Save key"), `worker-key-save:${id}`, addKey);
  const allow = () => { save.disabled = !!s.busy || !NAME.test(name.value.trim()) || !value.value().trim(); };
  allow();
  name.oninput = fields.allow = allow;
  name.readOnly = value.el.readOnly = !!s.busy;
  focusKeyed(name, `worker-key-name:${id}`, addKey);
  focusKeyed(value.el, `worker-key-value:${id}`, addKey);
  const cancel = focusKeyed(button("Cancel", () => { close(s); s.error = undefined; render(); }, "btn"), `worker-key-cancel:${id}`, addKey);
  cancel.disabled = !!s.busy;
  const el = h("form", { class: "worker-key-form", "aria-label": "Add a key" }, name, value.el, save, cancel);
  el.addEventListener("submit", e => {
    e.preventDefault();
    if (save.disabled) return;
    void change(s, "save", () => call<string[]>("worker_key_set", { id, name: name.value.trim(), value: value.value() }))
      .then(ok => { if (ok) { close(s); render(); } });
  });
  return el;
}
