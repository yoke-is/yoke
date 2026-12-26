// The Agents panel's list of the agents this Mac's node runs for the project: each one's state,
// read from the node, and Stop for one that runs. They aren't in kitchen's roster.

import { call, render, showNotice } from "../app";
import { button, h } from "../dom";
import { SOON } from "../renderSoon";
import { isGuestIn } from "../role";
import type { Project, UiError } from "../logic";
import { backupChoice, nodeLife, stoppable, type NodeAgent, type NodeBackup } from "../nodeAgentsLogic";

const READ_EVERY_MS = 5_000;
const read = new Map<string, { at: number; agents: NodeAgent[]; backup: NodeBackup; unanswered?: boolean }>();
const reading = new Set<string>();
const next = new Map<string, ReturnType<typeof setTimeout>>();

/** Whether the section for `project` is on screen now. A read already scheduled can outlive the
 *  page itself (a test file's environment torn down), and then nothing shows. */
const showing = (project: string) =>
  typeof document !== "undefined" &&
  [...document.querySelectorAll<HTMLElement>(".node-agents")].some((e) => e.dataset.project === project);

/** Whether there is anything of `b` to show. */
const says = (b?: NodeBackup) => !!b && (!!backupChoice(b) || !!b.not_saved?.length);

/** What the section shows of `project`'s last read. With no agents, and nothing to say of their
 *  work, it is hidden, whether nothing is read yet, the node didn't answer or it runs none. */
const shown = (project: string) => {
  const got = read.get(project);
  return got?.agents.length || says(got?.backup) ? JSON.stringify([got!.agents, got!.backup, !!got!.unanswered]) : "";
};

async function load(project: string) {
  reading.add(project);
  const before = shown(project);
  try {
    const [agents, backup] = await Promise.all([
      call<NodeAgent[] | null>("node_agents", { id: project }),
      // An agent and its Stop show whatever becomes of this one.
      call<NodeBackup | null>("node_backup", { id: project }).catch(() => read.get(project)?.backup),
    ]);
    read.set(project, { at: Date.now(), agents: Array.isArray(agents) ? agents : [], backup: backup ?? {} });
  } catch {
    // The node can't be asked now: keep what was read, with Stop, but not its states, and ask
    // again later.
    const was = read.get(project);
    read.set(project, { at: Date.now(), agents: was?.agents ?? [], backup: was?.backup ?? {}, unanswered: true });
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

/** This Mac's node agents in `p`, hidden when it has none. Read again every few seconds while it
 *  shows. */
export function nodeAgents(p: Project): HTMLElement | null {
  if (isGuestIn(p.id) || p.kitchen.host !== "local") return null;
  const got = read.get(p.id);
  if (!reading.has(p.id) && !next.has(p.id) && (!got || Date.now() - got.at >= READ_EVERY_MS)) void load(p.id);
  const agents = got?.agents ?? [];
  const el = h(
    "div",
    { class: "node-agents", "data-project": p.id },
    h("h3", {}, "On this Mac's node"),
    h("ul", {}, ...agents.map((a) => row(p, a, !!got?.unanswered))),
    ...saved(p, got?.backup ?? {}),
  );
  el.hidden = !agents.length && !says(got?.backup);
  return el;
}

/** Where agents' commits are saved, with the owner's choice, and each task whose last commit isn't. */
function saved(p: Project, b: NodeBackup): HTMLElement[] {
  const out: HTMLElement[] = [];
  const choice = backupChoice(b);
  if (choice) {
    const buttons = choice.actions.map(({ label, allow }) =>
      button(label, async () => {
        for (const other of buttons) other.disabled = true;
        try {
          await call<void>("node_backup_public", { id: p.id, remote: choice.remote, allow });
        } catch (e) {
          showNotice(`Your choice wasn't saved: ${(e as UiError).message}`);
          for (const other of buttons) other.disabled = false;
        }
        await load(p.id);
      }, "btn"));
    out.push(h("div", { class: "node-backup" }, h("p", {}, choice.text), h("div", { class: "node-backup-acts" }, ...buttons)));
  }
  if (b.not_saved?.length) {
    out.push(h("ul", { class: "node-not-saved" }, ...b.not_saved.map((t) =>
      h("li", {}, h("strong", {}, "Not backed up"), ` ${t.task} (${t.name}). ${t.why}`))));
  }
  return out;
}

function row(p: Project, a: NodeAgent, unanswered: boolean): HTMLElement {
  const life = nodeLife(unanswered ? "unanswered" : a.life);
  const stop = stoppable(a)
    ? button("Stop", async () => {
        stop!.disabled = true;
        try {
          await call<string>("node_agent_stop", { id: p.id, agent: a.id });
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
