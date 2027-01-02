import { open as chooseFolder } from "@tauri-apps/plugin-dialog";
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { askPublic } from "./askPublic";
import { packLine, type Pack } from "./deployPackLogic";
import { onResume } from "../stopSignal";
import { historyLines, undoesRollBack, type DeployEntry } from "./deployHistoryLogic";
import { sendsLine, type Sends } from "./deployPlanLogic";
import { deployWithKeys, workerKeys } from "./workerKeys";

/** GitHub check runs on the commit the project folder has checked out. */
export interface HeadChecks { sha: string; state: "passing" | "failing" | "pending" | "none" | "unknown"; failing: string[]; pending: string[] }
export type { DeployEntry };
/** Who a live preview can be set to open for: anyone, the project's people, or its owner and Admins. */
export type PreviewAccess = "public" | "permissioned" | "admins";
/** `access`: who can open the live preview; `ungated` is one deployed before previews had a sign-in
 * gate, which anyone with the address can open, and null is unread. `history`: the project's deploys,
 * rollbacks and takedowns, newest first. */
interface NamedPreview { id: string; name: string }
/** A preview the relay has up for this account that this Mac never logged: Yoke stopped after the
 * relay published its first deploy and before writing it down. Its name and folder were never sent. */
export interface Unlisted extends Pack { id: string; url: string | null }
export interface SiteState { local: boolean; site: string | null; worker?: string | null; refused?: string | null; without_worker?: string | null; live: string | null; access?: PreviewAccess | "ungated" | null; skipped?: string[]; history?: DeployEntry[]; can_roll_back?: boolean; pack?: Pack | null; products?: NamedPreview[]; unlisted?: Unlisted[] }
type Action = "deploying" | "taking_down" | "rolling_back";
type Busy = Action | null;
const COMMAND: Record<Action, string> = { deploying: "site_deploy", taking_down: "site_take_down", rolling_back: "site_roll_back" };
/** `skipped`: the files the latest deploy left out because they look private. `asking`: the person
 * chose Public and hasn't confirmed it. */
export type Preview = { value?: SiteState; loading: boolean; request?: symbol; busy: Busy; accessBusy?: boolean; asking?: boolean; error?: string; skipped?: string[]; stale?: boolean;
  /** The last read of the site failed, whatever `error` says now: a deploy sets and clears that too. */ unread?: boolean };
const previews = new Map<string, Preview>();
// What was read while stopped says so, and the stop held back the relay's answers: each one is read
// again the next time it is shown (Resume draws the window again). So is a picked folder's plan.
onResume(() => { for (const s of [...previews.values(), ...drafts.values()]) s.stale = true; });
const projectOf = (id: string) => id.split(".", 1)[0];

/** Changes to access for any preview in a project; settles once the relay has answered them all,
 * or the request's own time limit has passed. */
const changes = new Map<string, Promise<unknown>>();

/** Told each time this window changes preview `id` (its access, a deploy, a rollback, a takedown,
 *  a new product) or tried to and can't be sure it didn't: a copy read before (the epic panel's)
 *  reads it again. */
const listeners = new Set<(id: string) => void>();
export function onPreviewChange(fn: (id: string) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function noteChanged(id: string) {
  for (const fn of listeners) fn(id);
}

/** Change who can open preview `id`. */
export function setAccess(id: string, access: PreviewAccess): Promise<void> {
  const project = projectOf(id);
  noteChanged(id);
  const change = call<void>("site_access_set", { id, access });
  changes.set(project, Promise.allSettled([changes.get(project), change]).then(() => {}));
  return change;
}

/** `ask` for something that says who can open `project`'s preview: after a change on its way, and
 * again if one was made meanwhile, so an answer from before a change never shows after it. */
export async function readAccess<T>(project: string, ask: () => Promise<T>): Promise<T> {
  for (;;) {
    const change = changes.get(project);
    await change;
    if (changes.get(project) !== change) continue;
    const answer = await ask();
    if (changes.get(project) === change) return answer;
  }
}

export const readSite = (id: string) => readAccess(projectOf(id), () => call<SiteState>("site_deploy_state", { id }));

/** A read that failed can't vouch for what the relay said before it: that may have just changed. */
const unread = (s: Preview) => { s.unread = true; if (s.value) s.value = { ...s.value, access: null, pack: null }; };

/** Why the last action wasn't done. The read that a Resume asks for (`resumed`) is about the site,
 * so it leaves this on screen, whether the answer or the Resume came first. */
const answered = new WeakMap<Preview, string>();

async function load(id: string, s: Preview, resumed = false) {
  if (!resumed || answered.get(s) !== s.error) answered.delete(s);
  const request = s.request = Symbol();
  s.loading = true;
  s.asking = false;
  render();
  try {
    const value = await readSite(id);
    if (s.request === request) { s.value = value; s.skipped = value.skipped; s.error = undefined; s.unread = false; }
  } catch {
    if (s.request === request) { s.error = "Couldn't read this project's site. Try again."; unread(s); }
  } finally {
    if (s.request === request) {
      s.error = answered.get(s) ?? s.error;
      s.loading = false; render();
    }
  }
}

/** After an action: the history and whether Roll back has somewhere to go come from the log, the
 * preview's state and access from the relay, and what the next deploy sends from a fresh plan. The
 * action's own answer already set the address. */
async function refreshHistory(id: string, s: Preview) {
  try {
    const { history, can_roll_back, access, pack, site, worker, without_worker, refused } = await readSite(id);
    s.unread = false;
    if (s.value) s.value = { ...s.value, history, can_roll_back, access, pack, site, worker, without_worker, refused };
  } catch { unread(s); }
  render();
}

async function act(id: string, s: Preview, busy: Action) {
  if (s.busy || s.accessBusy) return;
  s.busy = busy;
  s.error = undefined;
  render();
  try {
    const entry = await (busy === "deploying" ? deployWithKeys(id) : call<DeployEntry>(COMMAND[busy], { id })).finally(() => noteChanged(id));
    if (!entry.ok) s.error = entry.reason ?? "That didn't go through. Try again.";
    else {
      if (s.value) s.value = { ...s.value, live: entry.action === "take_down" ? null : entry.url ?? null };
      // A rollback's files are an earlier upload's, whose skipped list the log doesn't repeat.
      s.skipped = entry.action === "deploy" ? entry.skipped ?? [] : undefined;
      const project = projectOf(id);
      if (project !== id && entry.action === "take_down") {
        const main = previews.get(project);
        if (main?.value) main.value.products = main.value.products?.filter(product => product.id !== id);
        previews.delete(id);
        if (main?.loading) void load(project, main);
      } else void refreshHistory(id, s);
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    s.error = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : "That didn't go through. Try again.";
  } finally {
    // Words that say to Resume are over once that is done.
    if (s.error && !s.error.startsWith("Everything is stopped.")) answered.set(s, s.error);
    s.busy = null; render();
  }
}

/** Read the project's site again, keeping what's shown until the answer comes (the Deploy tab's Refresh). */
export function reloadPreview(p: Project) {
  const products = previews.get(p.id)?.value?.products ?? [];
  for (const id of [p.id, ...products.map(product => product.id)]) {
    const state = previews.get(id);
    if (state && !state.busy && !state.accessBusy && !state.loading) void load(id, state);
  }
  const draft = drafts.get(p.id);
  if (draft?.folder && !draft.busy) void readSends(p, draft, draft.folder, true);
}

/** Shipped just changed who can open preview `id`: this tab's copy says the same, or, when
 * the change couldn't be confirmed (null), that it has to be read again. */
export function noteAccess(id: string, access: PreviewAccess | null) {
  noteChanged(id);
  const value = previews.get(id)?.value;
  if (value) value.access = access;
}

function previewFor(id: string): Preview {
  const existing = previews.get(id);
  if (existing?.stale && !existing.busy && !existing.accessBusy && !existing.loading) {
    existing.stale = false;
    queueMicrotask(() => void load(id, existing, true));
  }
  if (existing) return existing;
  const state: Preview = { loading: true, busy: null };
  previews.set(id, state);
  queueMicrotask(() => void load(id, state));
  return state;
}

function productSection(id: string, state: Preview, title: string, checks?: HeadChecks | null) {
  return previewSection(state, () => void act(id, state, "deploying"), () => void act(id, state, "taking_down"), checks, () => void act(id, state, "rolling_back"), async access => {
    if (state.busy || state.accessBusy || state.loading) return;
    state.accessBusy = true; state.error = undefined; render();
    try { await setAccess(id, access); await load(id, state); }
    catch { await load(id, state); state.error = "Couldn't finish saving preview access. Check the current setting before retrying."; }
    finally { state.accessBusy = false; render(); }
  }, () => { void call("site_preview_open", { id }).catch(() => { state.error = "Couldn't open the preview. Log in and try again."; render(); }); }, title, id);
}

/** `worker`: the picked folder deploys as a Worker; `keys`: the preview id its refused deploy had, whose
 * keys can then be saved before it is ever up. `sends`: what the picked folder's deploy sends, once read; `asked`: how many reads were asked. */
type Draft = { name: string; folder: string; busy?: boolean; choosing?: boolean; error?: string; sends?: string; asked?: number; stale?: boolean; worker?: boolean; keys?: string };
const drafts = new Map<string, Draft>();

/** Read what `folder` would deploy as a product of `p`, for the form to say before a name is given.
 * Each pick reads again, the same folder too, and so does Refresh, which keeps the line until the
 * answer comes; only the last read's answer is shown, and none once the form is closed. */
async function readSends(p: Project, draft: Draft, folder: string, keep = false) {
  const asked = (draft.asked ?? 0) + 1;
  draft.asked = asked;
  draft.stale = false;
  if (!keep) draft.sends = undefined;
  let line: string, worker = false;
  try {
    const plan = await call<Sends>("site_product_plan", { id: p.id, folder });
    line = sendsLine(plan);
    worker = !!plan.worker;
  }
  catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    line = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : "Couldn't read what this folder deploys. Choose it again.";
  }
  if (drafts.get(p.id) !== draft || draft.asked !== asked) return;
  draft.sends = line;
  draft.worker = worker;
  render();
}

async function deployProduct(p: Project, state: Preview, draft: Draft) {
  if (draft.busy || draft.choosing || !draft.name.trim() || !draft.folder) return;
  draft.busy = true;
  draft.error = undefined;
  render();
  try {
    const entry = await deployWithKeys(p.id, { name: draft.name, folder: draft.folder }).finally(() => noteChanged(p.id));
    if (!entry.ok) {
      draft.error = entry.reason ?? "That didn't go through. Try again.";
      if (draft.worker) draft.keys = entry.project;
    } else {
      drafts.delete(p.id);
      previews.delete(entry.project);
      await load(p.id, state);
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    draft.error = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : "That didn't go through. Try again.";
  } finally { draft.busy = false; render(); }
}

function addProduct(p: Project, state: Preview): HTMLElement {
  const draft = drafts.get(p.id);
  if (!draft) return focusKeyed(button("Add a product", () => {
    drafts.set(p.id, { name: "", folder: "" });
    render();
  }, "btn deploy-add-product"), "deploy-add-product", "deploy-product-name");
  if (draft.stale && draft.folder && !draft.busy) {
    draft.stale = false;
    queueMicrotask(() => void readSends(p, draft, draft.folder, true));
  }
  const name = focusKeyed(h("input", { type: "text", required: "", autocomplete: "off" }), "deploy-product-name");
  name.value = draft.name;
  name.readOnly = !!draft.busy;
  const choose = focusKeyed(button("Choose…", () => {
    if (draft.choosing || draft.busy) return;
    draft.choosing = true;
    draft.error = undefined;
    render();
    void chooseFolder({ directory: true, defaultPath: p.folder, title: "Choose a product folder" }).then(folder => {
      if (typeof folder === "string") { draft.folder = folder; void readSends(p, draft, folder); }
    }, () => { draft.error = "Couldn't choose a folder. Try again."; })
      .finally(() => { draft.choosing = false; render(); });
  }, "btn"), "deploy-product-folder", "deploy-product-name");
  choose.setAttribute("aria-label", "Choose folder");
  choose.disabled = !!draft.busy || !!draft.choosing;
  const submit = focusKeyed(h("button", { class: "deploy-site", type: "submit" }, draft.busy ? "Deploying…" : "Deploy preview"), "deploy-product-submit", "deploy-product-name");
  const allowSubmit = () => { submit.disabled = !!draft.busy || !!draft.choosing || !draft.name.trim() || !draft.folder; };
  allowSubmit();
  name.addEventListener("input", () => {
    draft.name = name.value;
    allowSubmit();
    // Another name is another preview, with keys of its own.
    if (draft.keys) { draft.keys = undefined; render(); }
  });
  const cancel = focusKeyed(button("Cancel", () => { drafts.delete(p.id); render(); }, "btn"), "deploy-product-cancel", "deploy-add-product");
  cancel.disabled = !!draft.busy;
  const price = state.value?.pack;
  const form = h("form", { class: "deploy-note deploy-product-form", "aria-label": "Add a product" },
    h("label", {}, "Name", name),
    h("div", { class: "deploy-product-folder" }, h("span", {}, "Folder"), choose,
      draft.folder ? h("span", {}, draft.folder.startsWith(`${p.folder}/`) ? draft.folder.slice(p.folder.length + 1) : draft.folder) : null),
    h("p", {}, draft.sends ?? "New previews are Permissioned.", " ", packLine(price && { ...price, state: "none" }, false).text),
    h("div", { class: "deploy-actions" }, submit, cancel),
    draft.error ? h("p", { role: "alert" }, draft.error) : null);
  form.addEventListener("submit", e => { e.preventDefault(); void deployProduct(p, state, draft); });
  // Beside the form, not in it: Keys has a form of its own.
  return draft.keys ? h("div", {}, form, h("section", { class: "deploy-note deploy-preview", "aria-label": `Keys for ${draft.name.trim()}` }, workerKeys(draft.keys, false))) : form;
}

type Removal = { busy: boolean; error?: string };
const removals = new Map<string, Removal>();

async function takeDownUnlisted(state: Preview, id: string) {
  if (removals.get(id)?.busy) return;
  const removal: Removal = { busy: true };
  removals.set(id, removal);
  render();
  try {
    const entry = await call<DeployEntry>("site_take_down", { id, unlisted: true }).finally(() => noteChanged(id));
    if (!entry.ok) removal.error = entry.reason ?? "That didn't go through. Try again.";
    else {
      removals.delete(id);
      if (state.value) state.value = { ...state.value, unlisted: state.value.unlisted?.filter(u => u.id !== id) };
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    removal.error = (err?.kind === "stopped" || err?.kind === "invalid") && err.message ? err.message : "That didn't go through. Try again.";
  } finally { removal.busy = false; render(); }
}

/** Kept apart from loading so it renders without a backend. */
export function unlistedSection(projectId: string, preview: Unlisted, removal: Removal | undefined, takeDown: () => void, waiting = false): HTMLElement {
  const own = preview.id === projectId;
  const title = own ? "Preview missing from this Mac" : "Product missing from this Mac";
  const address = preview.url?.replace(/^https:\/\//, "");
  const linkKey = `deploy-unlisted-live:${preview.id}`;
  const link = preview.url && address ? focusKeyed(h("a", { href: preview.url, class: "deploy-live" }, address), linkKey) : null;
  link?.addEventListener("click", e => { e.preventDefault(); void call("open_url", { url: preview.url }).catch(() => {}); });
  const down = focusKeyed(button(removal?.busy ? "Taking down…" : "Take down", takeDown, "deploy-take-down"), `deploy-unlisted-take-down:${preview.id}`, linkKey);
  // While the project deploys, it may be deploying this very preview.
  down.disabled = !!removal?.busy || waiting;
  const line = packLine(preview, true);
  return h("section", { class: "deploy-note deploy-preview deploy-unlisted", "aria-label": address ? `${title}: ${address}` : title },
    h("h3", {}, title),
    h("p", {}, `It's up for your account, but Yoke stopped before recording its deploy, so it renews until it's taken down. ${own ? "Deploy preview above to keep it." : "To keep it, add a product with its old name."}`),
    link ? h("p", {}, link) : null,
    h("p", { class: line.paused ? "deploy-pack paused" : "deploy-pack" }, line.text),
    h("div", { class: "deploy-actions" }, down),
    removal?.error ? h("p", { role: "alert" }, removal.error) : null);
}

/** Where `p` stands on its first deploy from Yoke: null until that is read, or when the last read failed, "shipped" once there has been one,
 *  "ready" with something in its folder to deploy, "nothing" without, "elsewhere" when it isn't deployed from here. */
export function firstDeploy(p: Project): "shipped" | "ready" | "nothing" | "elsewhere" | null {
  const { value: v, unread } = previewFor(p.id);
  if (!v || unread) return null;
  if (v.live || v.history?.length || v.products?.length || v.unlisted?.length || (v.pack && v.pack.state !== "none")) return "shipped";
  if (!v.local) return "elsewhere";
  return v.site !== null || v.worker || v.without_worker || v.refused ? "ready" : "nothing";
}

export function sitePreview(p: Project, checks?: HeadChecks | null): HTMLElement | null {
  const state = previewFor(p.id);
  const products = state.value?.products ?? [];
  const first = productSection(p.id, state, products.length ? p.name : "Preview", checks);
  if (!first) return null;
  return h("div", {}, first,
    ...products.map(({ id, name }) => productSection(id, previewFor(id), name, checks)),
    ...(state.value?.unlisted ?? []).map(u => unlistedSection(p.id, u, removals.get(u.id), () => void takeDownUnlisted(state, u.id),
      !!state.busy || !!state.loading || !!drafts.get(p.id)?.busy)),
    state.value?.local ? addProduct(p, state) : null);
}

/** A warning, never a block: Deploy stays available whatever the checks say. Passing checks need no line. */
export function checksNotice(c: HeadChecks): string | null {
  const at = c.sha.slice(0, 7);
  switch (c.state) {
    case "failing": return `Checks on ${at} are failing: ${c.failing.join(", ")}.${c.pending.length ? ` Still running: ${c.pending.join(", ")}.` : ""}`;
    case "pending": return `Checks on ${at} are still running: ${c.pending.join(", ")}.`;
    case "none": return `No checks ran on this commit (${at}).`;
    case "unknown": return `Couldn't read GitHub checks for ${at}.`;
    case "passing": return null;
  }
}

/** What Deploy again sends for a live Worker project, which the access text alone doesn't say. */
function againSends(v: SiteState): string | null {
  if (v.without_worker) return `Deploy again publishes ${v.site ? `${v.site}/` : "the project folder"} without the Worker in ${v.without_worker}: Yoke's server can't host a project's own Worker yet.`;
  if (v.worker) return `Deploy again builds the Worker in ${v.worker} with the project's own wrangler, then publishes it${v.site ? ` with ${v.site}/` : ""}.`;
  return null;
}

/** What a deploy to this preview publishes, and who can open it: the Preview section's first
 *  line, and the line beside an epic's Deploy button. */
export function siteLine(v: SiteState, readAgain = "Refresh to check it."): string {
  if (v.site === null) return sendsLine(v);
  const paused = v.pack?.state === "paused";
  if (paused || v.live) {
    const now = paused ? "Preview paused."
      : v.pack?.state === "down" ? "This preview is down. Deploy again to bring it back as Permissioned."
      : v.access === "public" ? "Public: anyone with the address can open it."
      : v.access === "permissioned" ? "Permissioned: only signed-in project members, and anyone who used a link from Use, can open it."
      : v.access === "admins" ? "Admins only: only the project's owner and Admins, signed in, and anyone who used a link from Use, can open it."
      : v.access === "ungated" ? "Public: anyone with the address can open it. Deploy again to make it Permissioned."
      : `Preview access couldn't be read. ${readAgain}`;
    return [now, v.live ? againSends(v) : null].filter(Boolean).join(" ");
  }
  return sendsLine(v);
}

/** Preview `id` was deployed from outside this tab (an epic's panel, a page card): read it again
 *  where this tab has it, so the tab shows the new upload, its address and its history. A read on
 *  its way may have started before the deploy; `load` supersedes it. */
export function noteDeployed(id: string) {
  noteChanged(id);
  const state = previews.get(id);
  if (state && !state.busy && !state.accessBusy) void load(id, state);
}

/** Kept apart from loading so each state renders without a backend. */

export function previewSection(s: Preview, deploy: () => void, takeDown: () => void, checks?: HeadChecks | null, rollBack: () => void = () => {}, changeAccess: (access: PreviewAccess) => void = () => {}, openPreview?: () => void, title = "Preview", id = ""): HTMLElement | null {
  const v = s.value;
  const attrs = { class: "deploy-note deploy-preview", "aria-label": title };
  if (!v) return s.error ? h("section", attrs, h("h3", {}, title), h("p", { role: "alert" }, `${s.error} Refresh reads it again.`)) : null;
  if (!v.local) return null;
  const live = v.live;
  const paused = v.pack?.state === "paused";
  // The relay's word over this Mac's log: taken down some other way, so nobody can open it.
  const down = v.pack?.state === "down";
  // A preview that isn't up starts Permissioned; a live one whose access is unread claims neither.
  const current = v.access === "ungated" ? "public" : v.access ?? (live && !down ? "" : "permissioned");
  const select = h("select", { "aria-label": "Preview access" }, current ? null : h("option", { value: "" }, "Unknown"), h("option", { value: "permissioned" }, "Permissioned"), h("option", { value: "admins" }, "Admins only"), h("option", { value: "public" }, "Public"));
  select.value = current;
  select.disabled = !live || paused || !v.access || v.access === "ungated" || s.loading || !!s.busy || !!s.accessBusy;
  select.addEventListener("change", () => {
    const value = select.value;
    select.value = current;
    if (value === "permissioned" || value === "admins") changeAccess(value);
    else if (value === "public") { s.asking = true; render(); }
  });
  const accessKey = `deploy-access:${id}`;
  const linkKey = `deploy-live:${id}`;
  focusKeyed(select, accessKey, `${accessKey}:cancel`);
  const ask = s.asking && v.access !== "public" && !select.disabled
    ? askPublic(accessKey, accessKey, linkKey, yes => { s.asking = false; if (yes) changeAccess("public"); else render(); })
    : null;
  // Disabled while the preview changes, each hands focus to the preview's address.
  const deployBtn = focusKeyed(button(s.busy === "deploying" ? "Deploying…" : live ? "Deploy again" : "Deploy preview", deploy, "deploy-site"), `deploy-site:${id}`, linkKey);
  deployBtn.disabled = !!s.busy || !!s.accessBusy || s.loading || v.site === null;
  const downBtn = live ? focusKeyed(button(s.busy === "taking_down" ? "Taking down…" : "Take down", takeDown, "deploy-take-down"), `deploy-take-down:${id}`, linkKey) : null;
  if (downBtn) downBtn.disabled = !!s.busy || !!s.accessBusy || s.loading;
  // Rolling back again returns to the newer upload, so after a rollback the button says so.
  const undoing = undoesRollBack(v.history ?? []);
  // A paused preview is never offered Roll back: the upload before its paused page is the site
  // that went unpaid, and the relay refuses it, as it does for one that is down.
  const backBtn = live && v.can_roll_back && !paused && !down ? focusKeyed(button(s.busy === "rolling_back" ? "Rolling back…" : undoing ? "Undo roll back" : "Roll back", rollBack, "deploy-roll-back"), `deploy-roll-back:${id}`, linkKey) : null;
  if (backBtn) backBtn.disabled = !!s.busy || !!s.accessBusy || s.loading;
  const now = Date.now();
  const history = v.history?.length
    ? h("ol", { class: "deploy-history", "aria-label": "Deploy history" }, ...historyLines(v.history, now).map(line => h("li", {}, line)))
    : null;
  const notice = v.site !== null && checks ? checksNotice(checks) : null;
  const link = live ? h("a", { href: live, class: "deploy-live" }, live.replace(/^https:\/\//, "")) : null;
  if (link) focusKeyed(link, linkKey);
  link?.addEventListener("click", e => { e.preventDefault(); if (openPreview) openPreview(); else void call("open_url", { url: live }).catch(() => {}); });
  return h("section", attrs,
    h("h3", {}, title),
    h("p", {}, siteLine(v)),
    ask ?? h("label", {}, "Access ", select),
    link ? h("p", {}, link) : null,
    v.site !== null || live || paused ? (line => h("p", { class: line.paused ? "deploy-pack paused" : "deploy-pack", ...(line.paused ? { role: "status" } : {}) }, line.text))(packLine(v.pack, !!live)) : null,
    live && s.skipped?.length ? h("p", { class: "deploy-skipped" }, `${s.skipped.length} ${s.skipped.length === 1 ? "file" : "files"} skipped because ${s.skipped.length === 1 ? "it looks" : "they look"} private: ${s.skipped.join(", ")}`) : null,
    notice ? h("p", { class: `deploy-checks ${checks!.state}`, role: "status" }, notice) : null,
    h("div", { class: "deploy-actions" }, deployBtn, backBtn, downBtn),
    s.error ? h("p", { role: "alert" }, s.error) : null,
    id && (v.worker || v.refused || v.without_worker) ? workerKeys(id, !!live, !!v.worker) : null,
    history ? h("h4", {}, "History") : null,
    history,
  );
}
