// The Agents panel's list of the agents this Mac's node runs for the project: each one's state,
// read from the node, and Stop for one that runs. They aren't in kitchen's roster.

import { call, render, showNotice } from "../app";
import { button, h } from "../dom";
import { isGuestIn } from "../role";
import type { Project, UiError } from "../logic";
import { nodeLife, stoppable, type NodeAgent } from "../nodeAgentsLogic";

const READ_EVERY_MS = 5_000;
const read = new Map<string, { at: number; agents: NodeAgent[] }>();
const reading = new Set<string>();

async function load(project: string) {
  reading.add(project);
  try {
    const agents = await call<NodeAgent[] | null>("node_agents", { id: project });
    read.set(project, { at: Date.now(), agents: Array.isArray(agents) ? agents : [] });
  } catch {
    // The node can't be asked now: keep what was read, and ask again later.
    read.set(project, { at: Date.now(), agents: read.get(project)?.agents ?? [] });
  } finally {
    reading.delete(project);
    render();
  }
}

/** This Mac's node agents in `p`, or nothing when it has none. Read again every few seconds. */
export function nodeAgents(p: Project): HTMLElement | null {
  if (isGuestIn(p.id) || p.kitchen.host !== "local") return null;
  const got = read.get(p.id);
  if (!reading.has(p.id) && (!got || Date.now() - got.at >= READ_EVERY_MS)) void load(p.id);
  if (!got?.agents.length) return null;
  return h(
    "div",
    { class: "node-agents" },
    h("h3", {}, "On this Mac's node"),
    h("ul", {}, ...got.agents.map((a) => row(p, a))),
  );
}

function row(p: Project, a: NodeAgent): HTMLElement {
  const life = nodeLife(a.life);
  const stop = stoppable(a)
    ? button("Stop", async () => {
        stop!.disabled = true;
        try {
          await call<string>("node_agent_stop", { id: p.id, agent: a.id });
        } catch (e) {
          showNotice(`${a.name} didn't stop: ${(e as UiError).message}`);
        }
        await load(p.id);
      }, "btn node-agent-row-stop")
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
