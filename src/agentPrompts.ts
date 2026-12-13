// Agents stopped at a numbered choice on their screen, per project, read with
// each status light, and answering one from the thread.

import { call, render, state } from "./app";
import { agentName } from "./agentLogic";
import { agents } from "./agents";
import { answerFailed, promptCandidates, type AgentPrompt } from "./promptLogic";
import type { KitchenStatus, Project } from "./logic";

export const prompts = {
  /** Each project's prompts, as last read. */
  open: new Map<string, AgentPrompt[]>(),
  /** Prompts whose answer is on its way, by id. */
  sending: new Set<string>(),
  /** What answering a project's last prompt said, when it wasn't simply pressed. */
  note: new Map<string, string>(),
  /** Each prompt just answered, by id: when, and on which project's agent. */
  answered: new Map<string, { at: number; project: string; agent: string }>(),
};

/** Bumped by each read and each answer: a read that comes back after either is stale. */
const seq = new Map<string, number>();
const bump = (id: string) => {
  const n = (seq.get(id) ?? 0) + 1;
  seq.set(id, n);
  return n;
};
/** How long a prompt just answered stays hidden: the agent's screen may not have redrawn yet. */
export const ANSWERED_MS = 10_000;

/** Projects whose read is still out: a slow host skips its next read instead of stacking them. */
const reading = new Set<string>();

/** Read the prompts on the screens of `st`'s agents that may be at one. */
export async function readPrompts(p: Project, st: KitchenStatus) {
  if (state.role === "guest" || reading.has(p.id)) return;
  const cooks = promptCandidates(st.agents);
  const mine = bump(p.id);
  let found: AgentPrompt[] = [];
  if (cooks.length) {
    reading.add(p.id);
    try {
      found = await call<AgentPrompt[]>("agent_prompts", { id: p.id, cooks });
    } catch {
      // Unreadable this time: keep what was shown; the next read tries again.
      return;
    } finally {
      reading.delete(p.id);
    }
  }
  if (seq.get(p.id) !== mine) return;
  const now = Date.now();
  // A hold ends after its time, or once a read of that agent no longer shows the
  // prompt: if the same prompt comes back after that, it is asking again.
  for (const [id, h] of prompts.answered) {
    const seen = h.project === p.id && cooks.includes(h.agent);
    if (now - h.at > ANSWERED_MS || (seen && !found.some((x) => x.id === id))) prompts.answered.delete(id);
  }
  found = found.filter((x) => !prompts.answered.has(x.id));
  const was = prompts.open.get(p.id) ?? [];
  if (found.length) prompts.open.set(p.id, found);
  else prompts.open.delete(p.id);
  if (ids(was) !== ids(found)) {
    // What the last answer said was about prompts that have moved on.
    prompts.note.delete(p.id);
    render();
  }
}

const ids = (ps: AgentPrompt[]) => ps.map((x) => x.id).join(" ");

/** The shown names of the project's agents waiting at a prompt, the Concierge first. */
export function waitingNames(p: Project): string[] {
  const st = state.status.get(p.id);
  const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const list = prompts.open.get(p.id) ?? [];
  const role = (name: string) => roster.find((a) => a.name === name)?.role ?? "";
  return [...list]
    .sort((a, b) => Number(role(b.agent) === "sous") - Number(role(a.agent) === "sous"))
    .map((x) => agentName(p, { name: x.agent, role: role(x.agent) }, agents.aliases[p.id]));
}

/** The kitchen names of the project's agents waiting at a prompt (the same list as `waitingNames`). */
export function waitingAgents(p: Project): string[] {
  return (prompts.open.get(p.id) ?? []).map((x) => x.agent);
}

/** Press option `n` (1-based) of `ask`, if that same prompt is still on screen. */
export async function answerPrompt(p: Project, ask: AgentPrompt, n: number) {
  if (prompts.sending.has(ask.id)) return;
  prompts.sending.add(ask.id);
  bump(p.id);
  prompts.note.delete(p.id);
  render();
  try {
    const r = await call<"pressed" | "gone">("agent_answer", { id: p.id, cook: ask.agent, ask: ask.id, option: n });
    bump(p.id);
    if (r === "pressed") prompts.answered.set(ask.id, { at: Date.now(), project: p.id, agent: ask.agent });
    if (r === "gone") prompts.note.set(p.id, "That question was already answered or changed, so nothing was pressed.");
    const left = (prompts.open.get(p.id) ?? []).filter((x) => x.id !== ask.id);
    if (left.length) prompts.open.set(p.id, left);
    else prompts.open.delete(p.id);
  } catch (e) {
    const err = e as { kind?: string; message?: string };
    prompts.note.set(p.id, answerFailed(err?.kind, err?.message ?? String(e)));
  } finally {
    prompts.sending.delete(ask.id);
    render();
  }
}
