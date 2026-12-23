// Agent state beyond `kitchen status`: display names given in Yoke, and the
// per-project brief (active tickets' first lines, each cook's last report).

import { call, refreshProject, render, showNotice, state, statusWriter } from "./app";
import { SOON } from "./renderSoon";
import { agentName, unknownTickets } from "./agentLogic";
import { STANDBY_MS, clockKey, loadAutoRetire, observe, saveAutoRetire, shortTime, standBy } from "./autoRetire";
import type { AgentState, KitchenStatus, Project, UiError } from "./logic";
import { shownStatus } from "./statusLights";
import { ownProjects } from "./role";

export interface Brief {
  tickets: Record<string, string>;
  last_reports: Record<string, string>;
}

export const agents = {
  /** Project id → cook → display name. */
  aliases: {} as Record<string, Record<string, string>>,
  frontDesks: {} as Record<string, string>,
  clearingFrontDesk: new Set<string>(),
  briefs: new Map<string, Brief>(),
};

export async function loadAliases() {
  try {
    agents.aliases = (await call<{ projects: Record<string, Record<string, string>> }>("agent_aliases")).projects;
    render();
  } catch (e) {
    console.warn("yoke: agent names", e);
  }
}

export async function loadFrontDesks() {
  try {
    agents.frontDesks = (await call<Record<string, string> | null>("front_desks")) ?? {};
    render();
  } catch (e) {
    console.warn("yoke: front desks", e);
  }
}

/** Sends a project's chat to its Concierge again, in place of a Front desk an earlier version saved. */
export async function clearFrontDesk(project: string) {
  if (agents.clearingFrontDesk.has(project)) return;
  agents.clearingFrontDesk.add(project);
  render();
  try {
    await call("set_front_desk", { id: project, cook: null });
    delete agents.frontDesks[project];
  } catch (e) {
    showNotice((e as UiError).message);
  } finally {
    agents.clearingFrontDesk.delete(project);
    render();
  }
}

/** Save a display name; a blank one goes back to the kitchen name. */
export async function renameAgent(project: string, cook: string, alias: string): Promise<UiError | null> {
  try {
    agents.aliases = (await call<{ projects: Record<string, Record<string, string>> }>("set_agent_alias", { id: project, cook, alias })).projects;
    render();
    return null;
  } catch (e) {
    return e as UiError;
  }
}

/** Name the project's Concierge everywhere; a blank name goes back to "Concierge". */
export async function renameConcierge(project: string, name: string): Promise<UiError | null> {
  try {
    const p = await call<Project>("set_chief", { id: project, chief: name });
    state.projects = state.projects.map((x) => (x.id === p.id ? p : x));
    render();
    return null;
  } catch (e) {
    return e as UiError;
  }
}

/**
 * `kitchen clock-out` the cook, then read the project's agents again (so a
 * refused retire is asked again from fresh status). `warned`: the question
 * said what retiring loses; the backend refuses a cook with new work otherwise.
 */
export async function retireAgent(project: string, cook: string, warned: boolean): Promise<UiError | null> {
  try {
    await call("agent_retire", { id: project, cook, warned });
    return null;
  } catch (e) {
    return e as UiError;
  } finally {
    void refreshProject(project);
  }
}

/** Auto-retire's look at an idle agent: retired, asked for a handoff first, or waiting on a job
 *  it left running or for a task it could take. `waited`: it has had the long wait too. `idle`: ms since it went idle. */
async function retireFinished(project: string, cook: string, waited: boolean, idle: number): Promise<"retired" | "asked" | "waiting" | UiError> {
  try {
    return (await call<{ state: "retired" | "asked" | "waiting" }>("agent_retire_finished", { id: project, cook, waited, idle })).state;
  } catch (e) {
    return e as UiError;
  } finally {
    void refreshProject(project);
  }
}

export const autoRetire = loadAutoRetire();

/** Pin an agent so auto-retire passes it by, or let the clock run again. */
export function keepAgent(project: string, cook: string, keep: boolean) {
  if (keep) autoRetire.kept.add(clockKey(project, cook));
  else autoRetire.kept.delete(clockKey(project, cook));
  saveAutoRetire(autoRetire);
  void Promise.resolve(call("autoscale_kept", { kept: [...autoRetire.kept] })).catch(() => showNotice("Keep was saved here, but automatic staffing could not be updated. Use Stop until staffing settings are available again."));
  render();
}

let sweeping = false;
/** Read each project's agents and retire the ones idle past the delay (host only). */
export async function sweepIdle(now = Date.now()) {
  if (sweeping || state.role !== "host") return;
  sweeping = true;
  const said: string[] = [];
  // When each idle clock started is on screen (the retire countdown); when it was last seen isn't.
  const onScreen = () => JSON.stringify([ownProjects().map(shownStatus), [...autoRetire.idleSince].map(([k, c]) => [k, c.since]), [...(autoRetire.staffed ?? [])]]);
  const before = onScreen();
  try {
    const staffing = await call<{ enabled: boolean; managed: { change: { project: string; name: string; researcher?: boolean } }[] }>("autoscale_state");
    // Researchers Yoke keeps warm come and go by staffing's own rule even while staffing is off.
    autoRetire.staffed = new Set((staffing?.managed ?? []).filter(m => staffing?.enabled || m.change.researcher).map(m => clockKey(m.change.project, m.change.name)));
  } catch { /* Keep the last known staffing clocks while the backend is unavailable. */ }
  await Promise.allSettled(
    ownProjects().map(async (p) => {
      const publish = statusWriter(p.id);
      const st = await call<KitchenStatus>("kitchen_status", { id: p.id });
      publish(st);
      // Only a fresh read moves the clocks: a cached one would hide the gaps.
      for (const cook of observe(autoRetire, p.id, st.agents, now, !!p.improving)) {
        // Keep, the switch or the delay may have changed while an earlier retire ran.
        const k = clockKey(p.id, cook);
        if (!autoRetire.on || autoRetire.kept.has(k) || !autoRetire.idleSince.has(k)) continue;
        const shown = agentName(p, st.agents.find((a) => a.name === cook)!, agents.aliases[p.id]);
        const idle = now - autoRetire.idleSince.get(k)!.since;
        // The backend refuses one that picked up work since this read.
        const did = await retireFinished(p.id, cook, idle >= STANDBY_MS, idle);
        if (did === "waiting") {
          standBy(autoRetire, k, now);
          continue;
        }
        // One that was asked for a handoff, or that failed, gets a whole delay before the next try.
        if (did !== "retired") autoRetire.idleSince.delete(k);
        said.push(
          did === "retired" ? `Retired ${shown} in ${p.name}, idle ${shortTime(idle)}`
          : did === "asked" ? `Asked ${shown} in ${p.name} for a handoff before it retires`
          : `Couldn't auto-retire ${shown} in ${p.name}: ${did.message}`,
        );
      }
    }),
  );
  sweeping = false;
  if (said.length) showNotice(said.join(" · "));
  else if (onScreen() !== before) render(SOON);
}

export function startAutoRetire() {
  void sweepIdle();
  window.setInterval(() => void sweepIdle(), 60_000);
}

const briefing = new Set<string>();
/** When a project's brief last failed: not asked again from renders for BRIEF_RETRY_MS. */
const failedAt = new Map<string, number>();
const BRIEF_RETRY_MS = 15000;
/** Ticket ids a brief was asked for and still didn't name; not asked again. */
const unnamed = new Set<string>();

/** True when a brief arrived. */
export async function refreshBrief(project: string): Promise<boolean> {
  if (briefing.has(project)) return false;
  briefing.add(project);
  try {
    agents.briefs.set(project, await call<Brief>("agent_brief", { id: project }));
    failedAt.delete(project);
    render(SOON);
    return true;
  } catch (e) {
    failedAt.set(project, Date.now());
    console.warn("yoke: agent brief", e);
    return false;
  } finally {
    briefing.delete(project);
  }
}

/** Fetch a brief when a busy agent's ticket has no first line yet. */
export function ensureBrief(project: string, list: AgentState[]) {
  const missing = unknownTickets(list, agents.briefs.get(project)?.tickets).filter((t) => !unnamed.has(`${project}:${t}`));
  if (!missing.length || briefing.has(project)) return;
  if (Date.now() - (failedAt.get(project) ?? -Infinity) < BRIEF_RETRY_MS) return;
  for (const t of missing) unnamed.add(`${project}:${t}`);
  void refreshBrief(project).then((ok) => {
    // A failed read names nothing: ask again on a later render.
    if (!ok) for (const t of missing) unnamed.delete(`${project}:${t}`);
  });
}
