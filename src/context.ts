// Structured descriptions of on-screen elements. Each component stamps one on
// its root as `data-yoke-context` (JSON), so a selection over the window can
// tell the chief of staff what was selected without reading pixels.

import { kitchenLabel, withoutAgents, type AgentState, type Project } from "./logic";

export type View = "chat" | "board" | "library" | "memory" | "deploy" | "shipped" | "catchup";

export type YokeContext =
  | { kind: "project"; id: string; name: string; host: string; kitchen: string; folder: string; selected: boolean }
  | { kind: "agent"; project: string; name: string; role: string; state: string; working_on: string | null }
  | { kind: "control"; purpose: string; project?: string }
  | { kind: "view"; view: View; project: string }
  | { kind: "project-facts"; project: string; chief_of_staff: string; folder: string; beads: string }
  | { kind: "status"; project: string; problem: string }
  | { kind: "chat-message"; project: string; id: string; from: string; to: string; text: string }
  /** Visible text under a selection that covers no described element. */
  | { kind: "region"; text: string }
  | { kind: "bead"; id: string; title: string; status: string; column: string; epic: string | null; assignee: string | null }
  | { kind: "epic"; id: string; title: string; done: number; total: number; blocked: number };

export const CONTEXT_ATTR = "data-yoke-context";

export function projectContext(p: Project, selected: boolean): YokeContext {
  return {
    kind: "project",
    id: p.id,
    name: p.name,
    host: p.kitchen.host,
    kitchen: withoutAgents(p) ? "" : p.kitchen.name,
    folder: p.folder,
    selected,
  };
}

export function agentContext(p: Project, a: AgentState): YokeContext {
  return {
    kind: "agent",
    project: p.name,
    name: a.name,
    role: a.role,
    state: a.state,
    working_on: a.state === "busy" ? a.active : null,
  };
}

export function controlContext(purpose: string, p?: Project): YokeContext {
  return p ? { kind: "control", purpose, project: p.name } : { kind: "control", purpose };
}

export function factsContext(p: Project, beads: string): YokeContext {
  return {
    kind: "project-facts",
    project: p.name,
    chief_of_staff: `lead agent of ${kitchenLabel(p)}`,
    folder: p.folder,
    beads,
  };
}

/** A task card on the board; `column` is the lane it shows in, `epic` its epic's title. */
export function beadContext(
  b: { id: string; title: string; status: string; assignee: string | null },
  column: string,
  epic: string | null,
): YokeContext {
  return { kind: "bead", id: b.id, title: b.title, status: b.status, column, epic, assignee: b.assignee };
}

export function epicContext(e: { id: string; title: string }, done: number, total: number, blocked: number): YokeContext {
  return { kind: "epic", id: e.id, title: e.title, done, total, blocked };
}

/** Mark `el` as showing message `key` of `project`, so a selection over it stays in that message's
 *  channel; without a key, as words no channel is known for, such as a direct message. */
export function showsMessage<E extends HTMLElement>(el: E, project: string, key?: string): E {
  el.dataset.saidChannel = key ? `${project} ${key}` : "";
  return el;
}

/** Stamp `ctx` on `el` and return `el`, so it can wrap a constructor call. */
export function withContext<E extends Element>(el: E, ctx: YokeContext): E {
  el.setAttribute(CONTEXT_ATTR, JSON.stringify(ctx));
  return el;
}

/** The context stamped on `el`, or null if none or unreadable. */
export function readContext(el: Element): YokeContext | null {
  const raw = el.getAttribute(CONTEXT_ATTR);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as YokeContext;
  } catch {
    return null;
  }
}
