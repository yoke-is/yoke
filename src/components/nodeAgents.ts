// The Agents panel's list of the agents this Mac's node runs for the project: each one's state,
// read from the node, and Stop for one that runs. They aren't in kitchen's roster. In a project
// this person joined, they are the ones they started here for it.

import { call, render, showNotice } from "../app";
import { button, h } from "../dom";
import { SOON } from "../renderSoon";
import { browserGuest } from "../platform";
import { isGuestIn, onServer } from "../role";
import type { Project, UiError } from "../logic";
import { ended, nodeLife, stoppable, type NodeAgent } from "../nodeAgentsLogic";

const READ_EVERY_MS = 5_000;
/** The last read of each project. `failed`: the Mac asked and couldn't read them. */
const read = new Map<string, { at: number; agents: NodeAgent[]; unanswered?: boolean; failed?: boolean }>();
const reading = new Set<string>();
const next = new Map<string, ReturnType<typeof setTimeout>>();

/** Whether the section for `project` is on screen now. A read already scheduled can outlive the
 *  page itself (a test file's environment torn down), and then nothing shows. */
const showing = (project: string) =>
  typeof document !== "undefined" &&
  [...document.querySelectorAll<HTMLElement>(".node-agents")].some((e) => e.dataset.project === project);

/** What the section shows of `project`'s last read. With no agents it is hidden when nothing is read
 *  yet or the node runs none; a read that failed says so, since agents may still run. */
const shown = (project: string) => {
  const got = read.get(project);
  return got && (got.agents.length || got.failed) ? JSON.stringify([got.agents, !!got.unanswered, !!got.failed]) : "";
};

async function load(project: string) {
  reading.add(project);
  const before = shown(project);
  try {
    const agents = await call<NodeAgent[] | null>(isGuestIn(project) ? "guest_own_agents" : "node_agents", { id: project });
    read.set(project, { at: Date.now(), agents: Array.isArray(agents) ? agents : [] });
  } catch (e) {
    // The node can't be asked now: keep what was read, with Stop, but not its states, and ask
    // again later. Other kinds, as while the project's swarm is being prepared, never asked.
    read.set(project, { at: Date.now(), agents: read.get(project)?.agents ?? [], unanswered: true, failed: (e as UiError | null)?.kind === "failed" });
  } finally {
    reading.delete(project);
    if (shown(project) !== before) render(SOON);
    clearTimeout(next.get(project));
    next.set(project, setTimeout(() => {
      next.delete(project);
      if (showing(project) && !reading.has(project)) void load(project);
    }, READ_EVERY_MS));
  }
}

/** This Mac's node agents in `p`, or that they couldn't be read; hidden when it has none. Read again every few seconds while it
 *  shows. */
export function nodeAgents(p: Project): HTMLElement | null {
  // Whatever this person's role is now, agents they started as an Owner stay theirs to stop.
  const here = isGuestIn(p.id) ? !browserGuest && !onServer(p.id) : p.kitchen.host === "local";
  if (!here) return null;
  const got = read.get(p.id);
  if (!reading.has(p.id) && !next.has(p.id) && (!got || Date.now() - got.at >= READ_EVERY_MS)) void load(p.id);
  const agents = got?.agents ?? [];
  const el = h(
    "div",
    { class: "node-agents", "data-project": p.id },
    h("h3", {}, "On this Mac's node"),
    h("ul", {}, ...agents.map((a) => row(p, a, !!got?.unanswered))),
    got?.failed ? h("p", { class: "note" }, "The node's agents can't be read now, so some may still be running. Yoke keeps trying.") : null,
  );
  el.hidden = !shown(p.id);
  return el;
}

function row(p: Project, a: NodeAgent, unanswered: boolean): HTMLElement {
  // One that ended stays ended; what the rest do isn't known while the node doesn't answer.
  const life = nodeLife(unanswered && !ended(a) ? "unanswered" : a.unstopped && a.life === "running" ? "unstopped" : a.life);
  const stop = stoppable(a)
    ? button("Stop", async () => {
        stop!.disabled = true;
        try {
          await call<string>(isGuestIn(p.id) ? "guest_own_agent_stop" : "node_agent_stop", { id: p.id, agent: a.id });
        } catch (e) {
          showNotice(`${a.name} didn't stop: ${(e as UiError).message}`);
        }
        await load(p.id);
      }, "btn danger node-agent-row-stop")
    : null;
  return h(
    "li",
    { class: "node-agent", "data-agent": a.id },
    h("span", { class: `node-life ${life.color}`, "aria-hidden": "true" }),
    h("span", { class: "node-agent-name" }, a.name),
    h("span", { class: "node-agent-state" }, life.word),
    stop,
  );
}
