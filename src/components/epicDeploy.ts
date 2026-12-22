import "../deploy.css";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { roleIn } from "../role";
import { connectionPauseReason, connectionsRunning } from "../stopSignal";
import { packLine } from "./deployPackLogic";
import { readSite, type DeployEntry, type SiteState } from "./sitePreview";

/** A preview an epic can deploy to: the project's own, or one of its named products. */
export interface Target { preview: string; name: string }
/** `targets`: the project's own preview first, then its named products that are up. `chosen`:
 *  epic id → where it deploys; an epic not listed deploys to the project's own. */
export interface Targets { targets: Target[]; chosen: Record<string, Target> }

type Read<T> = { value?: T; at: number; error?: boolean };
/** What each project's epics can deploy to, as last read. */
const targetsRead = new Map<string, Read<Targets>>();
/** Each preview's state (its site, price and address), as last read. */
const sitesRead = new Map<string, Read<SiteState>>();
/** Per epic (`project/epic`): a deploy or a choice on its way, and what the last one said. */
const doing = new Map<string, { busy?: "choosing" | "deploying"; status?: string }>();
/** The section drawn for each epic. It is redrawn in place when a read or an action ends: the
 *  Board redraws its drawer only when the task itself changed. */
const drawn = new Map<string, HTMLElement>();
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

const stale = (r: Read<unknown> | undefined) => !r || Date.now() - r.at > READ_AGAIN_MS;

function redrawProject(project: string) {
  for (const key of drawn.keys()) if (key.startsWith(`${project}/`)) redrawEpic(project, key.slice(project.length + 1));
}

async function loadTargets(project: string) {
  const was = targetsRead.get(project);
  const at = Date.now();
  targetsRead.set(project, { ...was, at });
  try {
    targetsRead.set(project, { value: await call<Targets>("epic_deploy_targets", { id: project }), at });
  } catch {
    targetsRead.set(project, { value: was?.value, at, error: true });
  }
  redrawProject(project);
}

async function loadSite(project: string, preview: string) {
  const was = sitesRead.get(preview);
  const at = Date.now();
  sitesRead.set(preview, { ...was, at });
  try {
    sitesRead.set(preview, { value: await readSite(preview), at });
  } catch {
    sitesRead.set(preview, { value: was?.value, at, error: true });
  }
  redrawProject(project);
}

/** Read the chosen preview's state once its target is known, unless a fresh read is in hand. */
function readChosen(project: string, epic: string) {
  const value = targetsRead.get(project)?.value;
  const at = value && targetOf(value, project, epic);
  if (at && !at.gone && stale(sitesRead.get(at.target.preview))) void loadSite(project, at.target.preview);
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
  readChosen(project, epic);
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
    status = entry.ok && entry.url ? `Deployed to ${target.name}: ${entry.url}` : entry.reason ?? `${target.name} wasn't deployed. Try again.`;
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    status = (err?.kind === "invalid" || err?.kind === "stopped") && err.message ? err.message : `${target.name} wasn't deployed. Try again.`;
  }
  doing.set(key, { status });
  await loadSite(project, target.preview);
}

function redrawEpic(project: string, epic: string) {
  const section = drawn.get(`${project}/${epic}`);
  if (section) section.replaceChildren(...contents(project, epic));
}

function contents(project: string, epic: string): HTMLElement[] {
  const head = h("h3", {}, "Deploy");
  const r = targetsRead.get(project);
  if (!r?.value) return [head, h("p", { class: "muted", role: "status" }, r?.error ? "Couldn't read where this epic can deploy. Open the epic again to retry." : "Reading where this epic can deploy…")];
  const at = targetOf(r.value, project, epic);
  if (!at) return [head, h("p", { class: "muted" }, "This project has no preview to deploy to.")];
  const state = doing.get(`${project}/${epic}`) ?? {};
  const select = h("select", { class: "epic-deploy-target", "aria-label": "Deploys to" }) as HTMLSelectElement;
  for (const t of r.value.targets) select.append(h("option", { value: t.preview }, t.preview === project ? `${t.name} (the project's usual)` : t.name));
  if (at.gone) select.append(h("option", { value: at.target.preview }, `${at.target.name} (taken down)`));
  select.value = at.target.preview;
  select.disabled = !!state.busy;
  select.addEventListener("change", () => void choose(project, epic, select.value));
  const site = sitesRead.get(at.target.preview);
  const v = site?.value;
  const go = button(state.busy === "deploying" ? "Deploying…" : `Deploy to ${at.target.name}`, () => void deploy(project, epic, at.target), "btn epic-deploy");
  go.disabled = !!state.busy || at.gone || !v || v.site === null;
  const about = at.gone ? `${at.target.name} was taken down. Choose where this epic deploys.`
    : !v ? site?.error ? `Couldn't read ${at.target.name}. Open the epic again to retry.` : `Reading ${at.target.name}…`
    : v.site === null ? v.refused ?? "No site found. Add an index.html, or build into dist, build, out or public."
    : packLine(v.pack, !!v.live).text;
  return [head,
    h("label", { class: "epic-deploy-row" }, "Deploys to ", select),
    h("p", { class: "epic-deploy-about" }, about),
    h("div", { class: "epic-deploy-actions" }, go),
    h("p", { class: "epic-deploy-status", role: "status" }, state.status ?? "")];
}

/** The epic panel's Deploy section, for a project on this Mac that the person hosts: where the
 *  epic deploys, chosen from the project's previews, and a button that deploys there. */
export function epicDeploySection(project: string, epic: string): HTMLElement {
  const section = h("section", { class: "task-section epic-deploy-section", "data-task-section": "deploy" });
  drawn.set(`${project}/${epic}`, section);
  section.replaceChildren(...contents(project, epic));
  if (stale(targetsRead.get(project))) void loadTargets(project).then(() => readChosen(project, epic));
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
}
