import "../deploy.css";
import { call } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { holdForPress } from "../pressHold";
import { roleIn } from "../role";
import { connectionPauseReason, connectionsRunning, onResume } from "../stopSignal";
import { packLine } from "./deployPackLogic";
import { deployWithKeys } from "./workerKeys";
import { noteDeployed, onPreviewChange, readSite, siteLine, type SiteState } from "./sitePreview";

/** A preview an epic can deploy to: the project's own, or one of its named products. */
export interface Target { preview: string; name: string }
/** `targets`: the project's own preview first, then its named products that are up. `chosen`:
 *  epic id → where it deploys; an epic not listed deploys to the project's own. `unreadable`: the
 *  saved choices can't be read, so no epic's is known. */
export interface Targets { targets: Target[]; chosen: Record<string, Target>; unreadable?: boolean }

/** A read: when it started and ended, and which request it is, so an older answer never replaces
 *  a newer. `changed`: what it read changed since, or may have, so nothing goes by it until the
 *  next read ends. */
type Read<T> = { value?: T; at: number; done?: number; request: symbol; loading?: boolean; error?: boolean; changed?: boolean };
/** What each project's epics can deploy to, as last read. */
const targetsRead = new Map<string, Read<Targets>>();
/** Each preview's state (its site, price and access), as last read. */
const sitesRead = new Map<string, Read<SiteState>>();
/** Per epic (`project/epic`): a deploy or a choice on its way, and what the last one said.
 *  `until`: what ends the truth of those words, everything resuming or preview `down` going down. */
const doing = new Map<string, { busy?: "choosing" | "deploying"; status?: string; until?: "resume" | { down: string } }>();
/** The section drawn for each epic. It is redrawn in place when a read or an action ends: the
 *  Board redraws its drawer only when the task itself changed. */
const drawn = new Map<string, HTMLElement>();
/** Per epic: the control a person had focused when a redraw disabled it (a deploy on its way), to
 *  focus again once it can take focus. */
const refocus = new Map<string, string>();
const READ_AGAIN_MS = 10_000;
/** A live preview whose access couldn't be read is read again when drawn, but not more often. */
const UNREAD_AGAIN_MS = 2_000;

/** The epic's target: its choice when it made one, else the project's own preview. `gone`: the
 *  product it chose was taken down, so it isn't one of `targets` any more. One that is up goes by
 *  its name now, not the one it had when chosen. */
export function targetOf(value: Targets, project: string, epic: string): { target: Target; gone: boolean } | null {
  const chose = value.chosen[epic];
  if (!chose) {
    const own = value.targets.find((t) => t.preview === project);
    return own ? { target: own, gone: false } : null;
  }
  const up = value.targets.find((t) => t.preview === chose.preview);
  return { target: up ?? chose, gone: !up };
}

/** Read again: never read, or (not while a read is on its way) after a failed read or once it is old. */
const stale = (r: Read<unknown> | undefined) => !r || (!r.loading && (!!r.error || Date.now() - r.at > READ_AGAIN_MS));
/** A preview's read is stale too when it couldn't say who can open a live preview, unless that is
 *  the answer: the relay says it isn't up (`Pack::is_up`), or everything is stopped. */
function siteStale(preview: string): boolean {
  const r = sitesRead.get(preview);
  if (stale(r)) return true;
  const v = r!.value;
  const up = !v?.pack || isUp(v.pack.state);
  return !r!.loading && connectionsRunning() && !!v?.live && v.access == null && up && Date.now() - (r!.done ?? r!.at) > UNREAD_AGAIN_MS;
}

const isUp = (state: string) => state === "live" || state === "paused";
const projectOf = (preview: string) => preview.split(".", 1)[0];
const epicsOf = (project: string) => [...drawn.keys()].filter((key) => key.startsWith(`${project}/`)).map((key) => key.slice(project.length + 1));
const onScreen = (project: string, epic: string) => !!drawn.get(`${project}/${epic}`)?.isConnected;

/** The preview `epic` deploys to, once that is known. */
function previewOf(project: string, epic: string): string | undefined {
  const value = targetsRead.get(project)?.value;
  return value && !value.unreadable ? targetOf(value, project, epic)?.target.preview : undefined;
}

/** This window changed preview `id`, or tried to: a section on screen reads its targets again now,
 *  and `id` when it deploys there; any other read is made again when it is next needed. A read on
 *  its way, which may predate the change, is superseded or dropped. */
onPreviewChange((id) => {
  const project = projectOf(id);
  const site = sitesRead.get(id);
  if (site) sitesRead.set(id, { ...site, changed: true, at: 0, loading: false, request: Symbol() });
  const open = epicsOf(project).filter((epic) => onScreen(project, epic));
  if (open.length) {
    void loadTargets(project);
    if (site && open.some((epic) => previewOf(project, epic) === id)) void loadSite(project, id);
    for (const epic of epicsOf(project)) redrawEpic(project, epic);
    return;
  }
  const targets = targetsRead.get(project);
  if (targets) targetsRead.set(project, { ...targets, at: 0, loading: false, request: Symbol() });
});

/** What was said or read while stopped isn't so once everything resumes: the previews on screen
 *  are read again now, the others when they are next drawn. */
onResume(() => {
  for (const [preview, r] of sitesRead) sitesRead.set(preview, { ...r, at: 0, loading: false, request: Symbol(), changed: true });
  for (const [key, state] of [...doing]) if (state.until === "resume") doing.delete(key);
  for (const [key, section] of drawn) {
    const [project, epic] = splitKey(key);
    if (section.isConnected) readChosen(project, epic);
    redrawEpic(project, epic);
  }
});
const splitKey = (key: string) => { const at = key.indexOf("/"); return [key.slice(0, at), key.slice(at + 1)] as const; };

/** Drop "Deployed to …" from every epic of `project` whose preview `isDown`. */
function dropDeployed(project: string, isDown: (preview: string) => boolean) {
  for (const [key, state] of [...doing]) {
    if (splitKey(key)[0] === project && typeof state.until === "object" && isDown(state.until.down)) doing.delete(key);
  }
}

async function loadTargets(project: string) {
  const was = targetsRead.get(project);
  const read: Read<Targets> = { value: was?.value, at: Date.now(), request: Symbol(), loading: true };
  targetsRead.set(project, read);
  let value = read.value, error = false;
  try { value = await call<Targets>("epic_deploy_targets", { id: project }); } catch { error = true; }
  if (targetsRead.get(project)?.request !== read.request) return;
  targetsRead.set(project, { ...read, value, loading: false, error });
  if (value && !error) dropDeployed(project, (preview) => !value.targets.some((t) => t.preview === preview));
  for (const epic of epicsOf(project)) {
    readChosen(project, epic);
    redrawEpic(project, epic);
  }
}

async function loadSite(project: string, preview: string) {
  const was = sitesRead.get(preview);
  const read: Read<SiteState> = { value: was?.value, at: Date.now(), request: Symbol(), loading: true, changed: was?.changed };
  sitesRead.set(preview, read);
  let value = read.value, error = false;
  try { value = await readSite(preview); } catch {
    // A failed read can't vouch for the price or access read before it: they may have changed.
    value = value && { ...value, access: null, pack: null };
    error = true;
  }
  if (sitesRead.get(preview)?.request !== read.request) return;
  sitesRead.set(preview, { ...read, value, loading: false, error, done: Date.now(), changed: false });
  // The relay may have it up though this Mac couldn't log the deploy.
  const up = value?.pack ? isUp(value.pack.state) || (value.pack.state === "none" && !!value.live) : !!value?.live;
  if (value && !error && !up) dropDeployed(project, (down) => down === preview);
  for (const epic of epicsOf(project)) redrawEpic(project, epic);
}

/** Read the chosen preview's state once its target is known, unless a fresh read is in hand. */
function readChosen(project: string, epic: string) {
  const value = targetsRead.get(project)?.value;
  const at = value && targetOf(value, project, epic);
  if (at && !value.unreadable && !at.gone && siteStale(at.target.preview)) void loadSite(project, at.target.preview);
}

async function choose(project: string, epic: string, preview: string) {
  const key = `${project}/${epic}`;
  // Taken before the save: a read that ends meanwhile may no longer list it.
  const target = preview === project ? undefined : targetsRead.get(project)?.value?.targets.find((t) => t.preview === preview);
  doing.set(key, { busy: "choosing" });
  redrawEpic(project, epic);
  try {
    await call("epic_deploy_target_set", { id: project, epic, preview: preview === project ? null : preview });
    doing.delete(key);
    // Saved, so it shows even when the read below fails.
    const read = targetsRead.get(project);
    if (read?.value) {
      const { [epic]: _, ...others } = read.value.chosen;
      targetsRead.set(project, { ...read, value: { ...read.value, unreadable: false, chosen: target ? { ...others, [epic]: target } : others } });
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    doing.set(key, { status: err?.kind === "invalid" && err.message ? err.message : "Couldn't save where this epic deploys. Try again." });
  }
  await loadTargets(project);
}

/** `shown`: who the panel said could open the preview when its button was drawn. */
async function deploy(project: string, epic: string, target: Target, shown: SiteState["access"]) {
  const key = `${project}/${epic}`;
  if (doing.get(key)?.busy) return;
  // The press may have held back a redraw that takes this button away: a product taken down
  // meanwhile isn't put back up, nor one published whose access isn't what the panel said or has
  // yet to be read again, nor any while the saved picks can't be read.
  const now = targetsRead.get(project)?.value;
  const up = now && !now.unreadable && now.targets.some((t) => t.preview === target.preview);
  const site = sitesRead.get(target.preview);
  const access = site?.value?.access;
  if (!up || site?.changed || (access && access !== shown)) return redrawEpic(project, epic);
  if (!connectionsRunning()) {
    doing.set(key, { status: connectionPauseReason("deploying"), until: "resume" });
    return redrawEpic(project, epic);
  }
  doing.set(key, { busy: "deploying", status: `Deploying to ${target.name}…` });
  redrawEpic(project, epic);
  let status = `${target.name} wasn't deployed. Try again.`;
  let until: "resume" | { down: string } | undefined;
  /** What to say of a Stop that overtook the deploy: that it is stopped, unless it has resumed since. */
  const stopped = (reason?: string) => {
    if (connectionsRunning() || !reason) return status;
    until = "resume";
    return reason;
  };
  try {
    const entry = await deployWithKeys(target.preview);
    const skipped = entry.ok ? entry.skipped ?? [] : [];
    if (entry.ok && entry.url) until = { down: target.preview };
    status = entry.ok && entry.url ? `Deployed to ${target.name}: ${entry.url}` : entry.stopped ? stopped(entry.reason) : entry.reason ?? status;
    if (skipped.length) status += `\n${skipped.length} ${skipped.length === 1 ? "file" : "files"} skipped because ${skipped.length === 1 ? "it looks" : "they look"} private: ${skipped.join(", ")}`;
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    if (err?.kind === "invalid" && err.message) status = err.message;
    if (err?.kind === "stopped") status = stopped(err.message);
  } finally {
    doing.set(key, { status, until });
    redrawEpic(project, epic);
    // Even a deploy that failed may have reached the relay: every copy reads it again.
    noteDeployed(target.preview);
    if (!sitesRead.get(target.preview)?.loading) void loadSite(project, target.preview);
  }
}

/** Redraw an epic's section, once a press on one of its controls has ended: replacing the pressed
 *  control would lose the click. */
function redrawEpic(project: string, epic: string) {
  const redraw = () => drawEpic(project, epic);
  if (!holdForPress(redraw, `epic-deploy:${project}/${epic}`)) redraw();
}

/** Draw an epic's section: its controls are replaced, keeping the focus a person had on one, and
 *  its status line keeps its element, so a screen reader announces the new words. A drop-down that
 *  would be drawn the same keeps its element too: taken off the page while open, it closes and
 *  loses the pick. */
function drawEpic(project: string, epic: string) {
  const section = drawn.get(`${project}/${epic}`);
  if (!section) return;
  const key = `${project}/${epic}`;
  const body = section.querySelector<HTMLElement>(".epic-deploy-body")!;
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && body.contains(active) ? active.dataset.focusKey : undefined;
  // Only while nothing else took focus in between.
  const want = focused ?? (!active || active === document.body ? refocus.get(key) : undefined);
  const [first, ...rest] = contents(project, epic);
  const row = body.firstElementChild;
  if (row && sameTargets(row, first)) {
    while (row.nextSibling) row.nextSibling.remove();
    body.append(...rest);
  } else body.replaceChildren(first, ...rest);
  section.querySelector(".epic-deploy-status")!.textContent = doing.get(key)?.status ?? "";
  refocus.delete(key);
  if (!want) return;
  const to = [...body.querySelectorAll<HTMLElement>("[data-focus-key]")].find((el) => el.dataset.focusKey === want);
  to?.focus({ preventScroll: true });
  if (!to || document.activeElement !== to) refocus.set(key, want);
}

/** Whether two drawn rows hold the same drop-down: its options, which is picked, and whether it can be used. */
function sameTargets(a: Element, b: Element): boolean {
  const [was, now] = [a, b].map((row) => row.querySelector("select"));
  return !!was && !!now && was.innerHTML === now.innerHTML && was.value === now.value && was.disabled === now.disabled;
}

function contents(project: string, epic: string): [HTMLElement, ...HTMLElement[]] {
  const key = `${project}/${epic}`;
  const r = targetsRead.get(project);
  if (!r?.value) return [h("p", { class: "muted", role: "status" }, r?.error ? "Couldn't read where this epic can deploy. Open the epic again to retry." : "Reading where this epic can deploy…")];
  const at = targetOf(r.value, project, epic);
  if (!at) return [h("p", { class: "muted" }, "This project has no preview to deploy to.")];
  const state = doing.get(key) ?? {};
  const select = focusKeyed(h("select", { class: "epic-deploy-target", "aria-label": "Deploys to" }) as HTMLSelectElement, `epic-deploy-target:${key}`);
  for (const t of r.value.targets) select.append(h("option", { value: t.preview }, t.preview === project ? `${t.name} (the project's usual)` : t.name));
  if (at.gone) select.append(h("option", { value: at.target.preview }, `${at.target.name} (taken down)`));
  if (r.value.unreadable) select.prepend(h("option", { value: "", disabled: "" }, "Choose…"));
  select.value = r.value.unreadable ? "" : at.target.preview;
  select.disabled = !!state.busy;
  select.addEventListener("change", () => void choose(project, epic, select.value));
  const row = h("label", { class: "epic-deploy-row" }, "Deploys to ", select);
  const about = (line: string) => h("p", { class: "epic-deploy-about" }, line);
  if (r.value.unreadable) return [row, about(`Yoke can't read where this project's epics were set to deploy. Choosing here starts over: its other epics go back to ${r.value.targets[0].name} until you choose again for each. The old file is kept on this Mac.`)];
  const again = r.error ? ["Couldn't read again where this epic can deploy. Open the epic again to retry."] : [];
  const site = sitesRead.get(at.target.preview);
  const v = site?.changed ? undefined : site?.value;
  const go = focusKeyed(button(state.busy === "deploying" ? "Deploying…" : `Deploy to ${at.target.name}`, () => void deploy(project, epic, at.target, v?.access), "btn epic-deploy"), `epic-deploy:${key}`);
  go.disabled = !!state.busy || at.gone || !v || v.site === null;
  const lines = at.gone ? [`${at.target.name} was taken down. Choose where this epic deploys.`]
    : !v ? [site?.error && !site.changed ? `Couldn't read ${at.target.name}. Open the epic again to retry.` : `Reading ${at.target.name}…`]
    : [...(site?.error ? [`Couldn't read ${at.target.name} again. Open the epic again to retry.`] : []), siteLine(v, "Open the epic again to check it."), ...(v.site !== null || v.live ? [packLine(v.pack, !!v.live).text] : [])];
  return [
    row,
    ...[...again, ...lines].map(about),
    h("div", { class: "epic-deploy-actions" }, go),
  ];
}

/** The epic panel's Deploy section, for a project on this Mac that the person hosts: where the
 *  epic deploys, chosen from the project's previews, and a button that deploys there. */
export function epicDeploySection(project: string, epic: string): HTMLElement {
  const section = h("section", { class: "task-section epic-deploy-section", "data-task-section": "deploy" },
    h("h3", {}, "Deploy"), h("div", { class: "epic-deploy-body" }), h("p", { class: "epic-deploy-status", role: "status" }));
  drawn.set(`${project}/${epic}`, section);
  if (connectionsRunning() && doing.get(`${project}/${epic}`)?.until === "resume") doing.delete(`${project}/${epic}`);
  drawEpic(project, epic);
  if (stale(targetsRead.get(project))) void loadTargets(project);
  else readChosen(project, epic);
  return section;
}

/** The epic's Deploy section where this person may deploy `p`: they host it, and it is on this
 *  Mac, where its files are. Elsewhere, none. */
export function epicDeployFor(p: Project, epic: string): HTMLElement | null {
  return roleIn(p.id) === "host" && p.kitchen.host === "local" ? epicDeploySection(p.id, epic) : null;
}

/** For tests: forget everything read and drawn. */
export function resetEpicDeploy() {
  targetsRead.clear();
  sitesRead.clear();
  doing.clear();
  drawn.clear();
  refocus.clear();
}
