// An agent's ask for a key: read here for the Inbox's row and one notification, and answered in a box
// of Yoke's own, the only place the key is pasted. What the agent wrote shows under "The agent says"
// and nowhere else; the rest is what Yoke worked out itself.
import "./keyAsk.css";
import { call, inboxShown, render, select, setView } from "../app";
import { inFront } from "../attention";
import { button, focusAgain, h } from "../dom";
import { HOST_ONLY } from "../imessageLogic";
import { isRemoteAgent } from "../logic";
import { ownProjects } from "../role";
import { closeX } from "./closeX";
import { leaveInboxFor } from "./inboxArrival";
import { keyField } from "./keyField";
import { modal } from "./modal";
import { showPreview } from "./sitePreview";
import { toast } from "./toast";
import { keySaved, publishes } from "./workerKeys";

/** An ask as `key_asks` gives it. `app`, `url` and `replaces` are Yoke's own facts: where the app is up,
 *  if it is, and whether it has a key with this name, null when the Keychain can't be read. */
export interface KeyAsk { id: string; preview: string; key: string; from: string; service: string; why: string; at: number; app: string; url: string | null; replaces: boolean | null }

export const keyAskProject = (a: KeyAsk) => a.preview.split(".", 1)[0];
/** All the row and the notification say of one: nothing in it is the agent's. */
export const keyAskTitle = (a: KeyAsk) => `An agent asks for a key for ${a.app}`;

/** What waits for the owner, by project, and the newest read: an older one that ends late is dropped. */
let asks = new Map<string, KeyAsk[]>();
let reads = 0;
export const waitingKeyAsks = (): KeyAsk[] => [...asks.values()].flat();

/** When this window opened: an ask from before then is in the Inbox, and isn't news. */
const openedAt = Math.floor(Date.now() / 1000);
const told = new Set<string>();

function tell(a: KeyAsk) {
  if (a.at < openedAt || told.has(a.id)) return;
  told.add(a.id);
  const title = keyAskTitle(a), body = "Open it in the Inbox.";
  if (!inFront()) void call("notify", { thread: keyAskProject(a), title, body, inbox: true }).catch(() => {});
  else if (!inboxShown()) toast(`${title}. ${body}`, { plain: true });
}

export async function refreshKeyAsks() {
  const read = ++reads;
  const here = ownProjects().filter(p => p.kitchen.host === "local" && !p.on_mac && !isRemoteAgent(p));
  // A project that couldn't be read keeps what it had.
  const next = await Promise.all(here.map(async ({ id }) => [id, await call<KeyAsk[] | null>("key_asks", { id }).catch(() => asks.get(id)) ?? []] as const));
  if (read !== reads) return;
  const before = JSON.stringify(waitingKeyAsks());
  asks = new Map(next);
  waitingKeyAsks().forEach(tell);
  if (JSON.stringify(waitingKeyAsks()) !== before) render();
}

/** Reads once the projects are in (`loaded`), as there is nothing to ask about before, then every half minute. */
export function startKeyAskPolling(loaded: Promise<unknown>) {
  void loaded.then(refreshKeyAsks);
  setInterval(() => void refreshKeyAsks(), 30_000);
}

/** What the box says of `a`: Yoke's facts, then the agent's words in a group of their own. */
function about(a: KeyAsk): HTMLElement[] {
  const fact = a.replaces === null ? [h("strong", {}, `Couldn't read ${a.app}'s keys from the Keychain,`), " so Yoke can't save one now. Close this and try again."]
    : a.replaces ? [h("strong", {}, `${a.app} has a key with this name.`), " Saving replaces it, and Yoke keeps no copy of the old one."]
    : [h("strong", {}, `New to ${a.app}:`), " it has no key with this name yet."];
  const said = (what: string, ...words: (Node | string)[]) => h("div", {}, h("dt", {}, what), h("dd", {}, ...words));
  return [
    h("div", { id: "key-ask-facts" },
      h("p", {}, "App: ", h("strong", {}, a.app), a.url ? `, ${a.url.replace(/^https:\/\//, "")}` : null),
      a.url ? null : h("p", {}, `${a.app} isn't up. Deploying puts it up; the Ship tab shows the price and who can open it.`),
      h("p", {}, ...fact)),
    h("section", { id: "key-ask-words", class: "key-ask-said", role: "group", "aria-labelledby": "key-ask-said" },
      h("h3", { id: "key-ask-said" }, "The agent says ", h("span", {}, "(Yoke hasn't checked any of this)")),
      h("dl", {}, said("Name", h("code", {}, a.key)), said("From", a.from), a.service ? said("For", `"${a.service}"`) : null, a.why ? said("Why", `"${a.why}"`) : null)),
  ];
}

/** The box for `asked`. `from`, which opened it, gets focus back. */
export function openKeyAsk(asked: KeyAsk, from: HTMLElement) {
  if (document.querySelector("dialog.key-ask")) return;
  let ask = asked, busy = false, ended = false;
  const field = keyField(() => controls());
  const count = h("span", { class: "key-ask-count" });
  const problem = h("p", { id: "key-ask-problem", class: "key-ask-problem", role: "alert" });
  const save = h("button", { type: "submit", class: "btn primary" }, "Save");
  const notNow = button("Not now", () => void answer(() => call("key_ask_decline", { ask: ask.id }), close), "btn");
  const title = h("h2", { id: "key-ask-title" }), facts = h("div", { tabindex: "-1" }), later = h("p");
  const form = h("form", {}, facts,
    h("div", { class: "key-ask-field" }, field.el, count),
    h("p", {}, "Use a key made for this app, never a password. The app's code can use this key, and agents write that code."),
    later,
    problem, h("div", { class: "key-ask-actions" }, save, notNow));
  // Kept out of what a person can drag to an agent: even the key's length isn't the agent's to hear.
  const el = h("dialog", { class: "key-ask", "aria-labelledby": "key-ask-title", "aria-describedby": "key-ask-facts", [HOST_ONLY]: "" },
    h("section", { class: "key-ask-card" }, closeX(() => close()), title, form));
  const release = modal(el, { escape: () => close() });

  /** All of the box that names the app, so no part of it keeps another's name when the ask changes. */
  function show() {
    title.textContent = keyAskTitle(ask);
    facts.replaceChildren(...about(ask));
    later.textContent = `Saving puts nothing live. ${ask.app} gets the key at its next deploy.`;
  }

  function controls() {
    const typed = field.value().trim().length;
    count.textContent = typed ? `${typed} character${typed === 1 ? "" : "s"}` : "";
    save.disabled = busy || ended || ask.replaces === null || !typed;
    notNow.disabled = busy || ended;
    field.el.readOnly = busy;
  }

  function close() {
    // An answer on its way is waited for, so the person hears what became of the key.
    if (busy) return;
    field.clear();
    release(false);
    if (el.open) el.close();
    el.remove();
    focusAgain(from);
  }

  function reread() {
    const now = waitingKeyAsks().find(a => a.id === ask.id);
    ended = !now;
    if (now) ask = now;
    show();
    controls();
  }

  async function answer<T>(send: () => Promise<T>, then: (done: T) => void) {
    busy = true;
    problem.textContent = "";
    controls();
    let done: { got: T } | undefined;
    try { done = { got: await send() }; }
    catch (e) { problem.textContent = (e as { message?: string } | null)?.message || "That didn't go through. Try again."; }
    // Read again either way: an answered ask leaves the Inbox, and a refused one may have changed.
    await refreshKeyAsks();
    busy = false;
    if (done) return then(done.got);
    const shown = () => ask.preview + facts.textContent, before = shown();
    reread();
    const changed = shown() !== before;
    // Named by what it says, so that VoiceOver reads it out.
    if (changed) {
      facts.setAttribute("role", "group");
      facts.setAttribute("aria-labelledby", "key-ask-problem key-ask-facts key-ask-words");
    }
    // What changed takes focus, not the field: a second Return there would save it unread.
    (ended ? el.querySelector<HTMLElement>(".dialog-x") : changed ? facts : field.el)?.focus();
  }

  // Nor is a double click two presses: the second may land after the box changed.
  save.addEventListener("click", e => { if (e.detail > 1) e.preventDefault(); });
  form.addEventListener("submit", e => {
    e.preventDefault();
    if (save.disabled) return;
    const { id, key, preview, replaces } = ask;
    void answer(() => call<{ names: string[]; same: boolean; recorded: boolean }>("key_ask_save", { ask: id, shown: { key, preview, replaces }, value: field.value() }), saved);
  });

  function saved({ names, same, recorded }: { names: string[]; same: boolean; recorded: boolean }) {
    field.clear();
    keySaved(ask.preview, names);
    const ship = button("Open the Ship tab", () => {
      close();
      const project = keyAskProject(ask);
      leaveInboxFor(project);
      showPreview(ask.preview);
      select(project);
      setView("deploy");
    }, "btn primary");
    // It takes focus, not a button: a second Return would leave before this was read.
    const words = h("div", { tabindex: "-1", class: "key-ask-saved" },
      recorded ? null : h("p", {}, "The key is saved on this Mac, but Yoke couldn't record it, so the agent wasn't told."),
      h("p", {}, `${recorded ? "Saved on this Mac. " : ""}${ask.app} doesn't have it yet: it goes with the next deploy.`),
      same ? h("p", {}, `That's the key ${ask.app} already had. If it expired, make a new one at the service.`) : null,
      h("p", {}, publishes(ask.app)),
      h("p", {}, "Your clipboard may still hold the key. Copy something else to clear it."));
    el.removeAttribute("aria-describedby");
    form.replaceWith(words, h("div", { class: "key-ask-actions" }, ship, button("Close", close, "btn")));
    words.focus();
  }

  show();
  controls();
  document.body.append(el);
  el.addEventListener("cancel", e => { e.preventDefault(); close(); });
  el.showModal();
  (ask.replaces === null ? notNow : field.el).focus();
  // The Keychain may be readable again. Nothing can be saved by what the box shows until then.
  if (ask.replaces === null) void refreshKeyAsks().then(reread);
}
