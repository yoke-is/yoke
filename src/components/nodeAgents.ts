// The Agents panel's list of the agents this Mac's node runs for the project: each one's state,
// read from the node, and Stop for one that runs. They aren't in kitchen's roster. In a project
// this person joined, they are the ones they started here for it.

import { call, render, showNotice } from "../app";
import { button, h } from "../dom";
import { SOON } from "../renderSoon";
import { browserGuest } from "../platform";
import { isGuestIn, onServer } from "../role";
import type { Project, UiError } from "../logic";
import { backupChoice, ended, nodeLife, stoppable, type NodeAgent, type NodeBackup } from "../nodeAgentsLogic";

const READ_EVERY_MS = 5_000;
/** The last read of each project. `failed`: the Mac asked for the agents and couldn't read them. */
const read = new Map<string, { at: number; agents: NodeAgent[]; backup: NodeBackup; unanswered?: boolean; failed?: boolean; stale?: boolean }>();
const reading = new Set<string>();
const next = new Map<string, ReturnType<typeof setTimeout>>();

/** Whether the section for `project` is on screen now. A read already scheduled can outlive the
 *  page itself (a test file's environment torn down), and then nothing shows. */
const showing = (project: string) =>
  typeof document !== "undefined" &&
  [...document.querySelectorAll<HTMLElement>(".node-agents")].some((e) => e.dataset.project === project);

/** Whether there is anything of `b` to show. */
const says = (b?: NodeBackup) => !!b && (!!backupChoice(b) || !!b.not_saved?.length);

/** What is said when the agents, or whether their work is saved, couldn't be read: one message for both.
 *  `here`: something of their saved work shows. */
const unread = (agents: boolean, saved: boolean, here: boolean) =>
  agents
    ? `The node's agents can't be read now, so some may still be running${!saved ? "" : here ? ", and what is said here of their saved work may be out of date" : ", and whether their work is saved couldn't be checked"}. Yoke keeps trying.`
    : saved
      ? "Whether agents' work is saved couldn't be checked just now, so anything here about it may be out of date. It is checked again every few seconds."
      : null;

/** What the section shows of `project`'s last read. With no agents, and nothing to say of their
 *  work, it is hidden when nothing is read yet or the node runs none; a read that failed says so,
 *  since agents may still run. */
const shown = (project: string) => {
  const got = read.get(project);
  return got && (got.agents.length || got.failed || says(got.backup) || got.stale)
    ? JSON.stringify([got.agents, got.backup, !!got.unanswered, !!got.failed, !!got.stale])
    : "";
};

async function load(project: string) {
  reading.add(project);
  const before = shown(project);
  const ask = <T>(cmd: string) =>
    call<T | null>(cmd, { id: project }).then((said) => ({ said, error: null }), (e) => ({ said: null, error: (e ?? {}) as Partial<UiError> }));
  // Agents in a project this person joined take no tasks from the server, so none of their work is saved.
  const joined = isGuestIn(project);
  const [agents, backup] = await Promise.all([
    ask<NodeAgent[]>(joined ? "guest_own_agents" : "node_agents"),
    joined ? { said: null, error: null } : ask<NodeBackup>("node_backup"),
  ]);
  const was = read.get(project);
  // What couldn't be read is kept as it was: the agents with Stop but not their states, and what the
  // owner may have to act on, which a node that isn't running doesn't say either.
  const unanswered = !!agents.error;
  const kept = !!was?.stale || says(was?.backup);
  // Not while the project is being prepared, when neither was asked.
  const stale = backup.error ? !unanswered || kept || backup.error.kind === "failed" : !backup.said && says(was?.backup);
  read.set(project, {
    at: Date.now(),
    agents: unanswered ? was?.agents ?? [] : Array.isArray(agents.said) ? agents.said : [],
    backup: (backup.error || stale ? was?.backup : backup.said) ?? {},
    unanswered,
    // Other kinds, as while the project's swarm is being prepared, never asked.
    failed: agents.error?.kind === "failed",
    stale,
  });
  reading.delete(project);
  if (shown(project) !== before) render(SOON);
  clearTimeout(next.get(project));
  next.set(project, setTimeout(() => {
    next.delete(project);
    if (showing(project) && !reading.has(project)) void load(project);
  }, READ_EVERY_MS));
}

/** This Mac's node agents in `p`, or that they couldn't be read, and where their work is saved; hidden
 *  when there is nothing to say. Read again every few seconds while it shows. */
export function nodeAgents(p: Project): HTMLElement | null {
  // Whatever this person's role is now, agents they started as an Owner stay theirs to stop.
  const here = isGuestIn(p.id) ? !browserGuest && !onServer(p.id) : p.kitchen.host === "local";
  if (!here) return null;
  const got = read.get(p.id);
  if (!reading.has(p.id) && !next.has(p.id) && (!got || Date.now() - got.at >= READ_EVERY_MS)) void load(p.id);
  const agents = got?.agents ?? [];
  const note = unread(!!got?.failed || !!got?.unanswered && !agents.length, !!got?.stale, says(got?.backup));
  const el = h(
    "div",
    { class: "node-agents", "data-project": p.id },
    h("h3", {}, "On this Mac's node"),
    h("ul", {}, ...agents.map((a) => row(p, a, !!got?.unanswered))),
    note ? h("p", { class: "node-stale" }, note) : null,
    ...saved(p, got?.backup ?? {}),
  );
  el.hidden = !shown(p.id);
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
