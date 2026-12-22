import "../deploy.css";
import { call } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { roleIn } from "../role";
import { connectionPauseReason, connectionsRunning } from "../stopSignal";
import { packLine } from "./deployPackLogic";
import { changesTo, noteDeployed, readSite, siteLine, type DeployEntry, type SiteState } from "./sitePreview";

/** A preview an epic can deploy to: the project's own, or one of its named products. */
export interface Target { preview: string; name: string }
/** `targets`: the project's own preview first, then its named products that are up. `chosen`:
 *  epic id → where it deploys; an epic not listed deploys to the project's own. */
export interface Targets { targets: Target[]; chosen: Record<string, Target> }

/** A read, when it started, and how many changes this window had made to what it read by then
 *  (`changesTo`). */
type Read<T> = { value?: T; at: number; seen: number; loading?: boolean; error?: boolean };
/** What each project's epics can deploy to, as last read. */
const targetsRead = new Map<string, Read<Targets>>();
/** Each preview's state (its site, price and access), as last read. */
const sitesRead = new Map<string, Read<SiteState>>();
/** Per epic (`project/epic`): a deploy or a choice on its way, and what the last one said. */
const doing = new Map<string, { busy?: "choosing" | "deploying"; status?: string }>();
/** The section drawn for each epic. It is redrawn in place when a read or an action ends: the
 *  Board redraws its drawer only when the task itself changed. */
const drawn = new Map<string, HTMLElement>();
/** Per epic: the control a person had focused when a redraw disabled it (a deploy on its way), to
 *  focus again once it can take focus. */
const refocus = new Map<string, string>();
const READ_AGAIN_MS = 10_000;

/** The epic's target: its choice when it made one, else the project's own preview. `gone`: the
 *  product it chose was taken down, so it isn't one of `targets` any more. */
export function targetOf(value: Targets, project: string, epic: string): { target: Target; gone: boolean } | null {
  const chose = value.chosen[epic];
  if (!chose) {
    const own = value.targets.find((t) => t.preview === project);
    return own ? { target: own, gone: false } : null;
  }
  return { target: chose, gone: !value.targets.some((t) => t.preview === chose.preview) };
}

/** Read again: never read, or (not while a read is on its way) after a failed read, a change this
 *  window made since, or once it is old. */
const stale = (r: Read<unknown> | undefined, key: string) => !r || (!r.loading && (!!r.error || r.seen !== changesTo(key) || Date.now() - r.at > READ_AGAIN_MS));
/** A preview's read is stale too when it couldn't say who can open a live preview. */
const siteStale = (preview: string) => {
  const r = sitesRead.get(preview);
  return stale(r, preview) || (!r!.loading && !!r!.value?.live && r!.value.access == null);
};
const projectKey = (project: string) => `project:${project}`;

const epicsOf = (project: string) => [...drawn.keys()].filter((key) => key.startsWith(`${project}/`)).map((key) => key.slice(project.length + 1));

async function loadTargets(project: string) {
  const was = targetsRead.get(project);
  const at = Date.now();
  const seen = changesTo(projectKey(project));
  targetsRead.set(project, { value: was?.value, at, seen, loading: true });
  try {
    targetsRead.set(project, { value: await call<Targets>("epic_deploy_targets", { id: project }), at, seen });
  } catch {
    targetsRead.set(project, { value: was?.value, at, seen, error: true });
  }
  for (const epic of epicsOf(project)) {
    readChosen(project, epic);
    redrawEpic(project, epic);
  }
}

async function loadSite(project: string, preview: string) {
  const was = sitesRead.get(preview);
  const at = Date.now();
  const seen = changesTo(preview);
  sitesRead.set(preview, { value: was?.value, at, seen, loading: true });
  try {
    sitesRead.set(preview, { value: await readSite(preview), at, seen });
  } catch {
    // A failed read can't vouch for the price or access read before it: they may have changed.
    sitesRead.set(preview, { value: was?.value && { ...was.value, access: null, pack: null }, at, seen, error: true });
  }
  for (const epic of epicsOf(project)) redrawEpic(project, epic);
}

/** Read the chosen preview's state once its target is known, unless a fresh read is in hand. */
function readChosen(project: string, epic: string) {
  const value = targetsRead.get(project)?.value;
  const at = value && targetOf(value, project, epic);
  if (at && !at.gone && siteStale(at.target.preview)) void loadSite(project, at.target.preview);
}

async function choose(project: string, epic: string, preview: string) {
  const key = `${project}/${epic}`;
  doing.set(key, { busy: "choosing" });
  redrawEpic(project, epic);
  try {
    await call("epic_deploy_target_set", { id: project, epic, preview: preview === project ? null : preview });
    doing.delete(key);
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    doing.set(key, { status: err?.kind === "invalid" && err.message ? err.message : "Couldn't save where this epic deploys. Try again." });
  }
  await loadTargets(project);
}

async function deploy(project: string, epic: string, target: Target) {
  const key = `${project}/${epic}`;
  if (doing.get(key)?.busy) return;
  if (!connectionsRunning()) {
    doing.set(key, { status: connectionPauseReason("deploying") });
    return redrawEpic(project, epic);
  }
  doing.set(key, { busy: "deploying", status: `Deploying to ${target.name}…` });
  redrawEpic(project, epic);
  let status: string;
  try {
    const entry = await call<DeployEntry>("site_deploy", { id: target.preview });
    const skipped = entry.ok ? entry.skipped ?? [] : [];
    status = entry.ok && entry.url ? `Deployed to ${target.name}: ${entry.url}` : entry.reason ?? `${target.name} wasn't deployed. Try again.`;
    if (skipped.length) status += `\n${skipped.length} ${skipped.length === 1 ? "file" : "files"} skipped because ${skipped.length === 1 ? "it looks" : "they look"} private: ${skipped.join(", ")}`;
    if (entry.ok) noteDeployed(target.preview);
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    status = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : `${target.name} wasn't deployed. Try again.`;
  }
  doing.set(key, { status });
  await loadSite(project, target.preview);
}

/** Redraw an epic's section: its controls are replaced, keeping the focus a person had on one,
 *  and its status line keeps its element, so a screen reader announces the new words. */
function redrawEpic(project: string, epic: string) {
  const section = drawn.get(`${project}/${epic}`);
  if (!section) return;
  const key = `${project}/${epic}`;
  const body = section.querySelector<HTMLElement>(".epic-deploy-body")!;
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && body.contains(active) ? active.dataset.focusKey : undefined;
  // Only while nothing else took focus in between.
  const want = focused ?? (!active || active === document.body ? refocus.get(key) : undefined);
  body.replaceChildren(...contents(project, epic));
  section.querySelector(".epic-deploy-status")!.textContent = doing.get(key)?.status ?? "";
  refocus.delete(key);
  if (!want) return;
  const to = [...body.querySelectorAll<HTMLElement>("[data-focus-key]")].find((el) => el.dataset.focusKey === want);
  to?.focus({ preventScroll: true });
  if (!to || document.activeElement !== to) refocus.set(key, want);
}

function contents(project: string, epic: string): HTMLElement[] {
  const key = `${project}/${epic}`;
  const r = targetsRead.get(project);
  if (!r?.value) return [h("p", { class: "muted", role: "status" }, r?.error ? "Couldn't read where this epic can deploy. Open the epic again to retry." : "Reading where this epic can deploy…")];
  const at = targetOf(r.value, project, epic);
  if (!at) return [h("p", { class: "muted" }, "This project has no preview to deploy to.")];
  const state = doing.get(key) ?? {};
  const select = focusKeyed(h("select", { class: "epic-deploy-target", "aria-label": "Deploys to" }) as HTMLSelectElement, `epic-deploy-target:${key}`);
  for (const t of r.value.targets) select.append(h("option", { value: t.preview }, t.preview === project ? `${t.name} (the project's usual)` : t.name));
  if (at.gone) select.append(h("option", { value: at.target.preview }, `${at.target.name} (taken down)`));
  select.value = at.target.preview;
  select.disabled = !!state.busy;
  select.addEventListener("change", () => void choose(project, epic, select.value));
  const site = sitesRead.get(at.target.preview);
  const v = site?.value;
  const go = focusKeyed(button(state.busy === "deploying" ? "Deploying…" : `Deploy to ${at.target.name}`, () => void deploy(project, epic, at.target), "btn epic-deploy"), `epic-deploy:${key}`);
  go.disabled = !!state.busy || at.gone || !v || v.site === null;
  const lines = at.gone ? [`${at.target.name} was taken down. Choose where this epic deploys.`]
    : !v ? [site?.error ? `Couldn't read ${at.target.name}. Open the epic again to retry.` : `Reading ${at.target.name}…`]
    : [...(site?.error ? [`Couldn't read ${at.target.name} again. Open the epic again to retry.`] : []), siteLine(v, "Open the epic again to check it."), ...(v.site !== null || v.live ? [packLine(v.pack, !!v.live).text] : [])];
  return [
    h("label", { class: "epic-deploy-row" }, "Deploys to ", select),
    ...lines.map((line) => h("p", { class: "epic-deploy-about" }, line)),
    h("div", { class: "epic-deploy-actions" }, go),
  ];
}

/** The epic panel's Deploy section, for a project on this Mac that the person hosts: where the
 *  epic deploys, chosen from the project's previews, and a button that deploys there. */
export function epicDeploySection(project: string, epic: string): HTMLElement {
  const section = h("section", { class: "task-section epic-deploy-section", "data-task-section": "deploy" },
    h("h3", {}, "Deploy"), h("div", { class: "epic-deploy-body" }), h("p", { class: "epic-deploy-status", role: "status" }));
  drawn.set(`${project}/${epic}`, section);
  redrawEpic(project, epic);
  if (stale(targetsRead.get(project), projectKey(project))) void loadTargets(project);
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
