// Structured descriptions of on-screen elements. Each component stamps one on
// its root as `data-yoke-context` (JSON), so a selection over the window can
// tell the chief of staff what was selected without reading pixels.

import { kitchenLabel, type AgentState, type Project } from "./logic";

export type View = "chat" | "board";

export type YokeContext =
  | { kind: "project"; id: string; name: string; host: string; kitchen: string; folder: string; selected: boolean }
  | { kind: "agent"; project: string; name: string; role: string; state: string; working_on: string | null }
  | { kind: "control"; purpose: string; project?: string }
  | { kind: "view"; view: View; project: string }
  | { kind: "project-facts"; project: string; chief_of_staff: string; folder: string; beads: string }
  | { kind: "status"; project: string; problem: string }
  | { kind: "board-column"; project: string; column: BoardColumn }
  | { kind: "chat-message"; project: string; id: string; from: string; to: string; text: string };

export type BoardColumn = "Backlog" | "Blocked" | "In progress" | "Done";
export const BOARD_COLUMNS: BoardColumn[] = ["Backlog", "Blocked", "In progress", "Done"];

export const CONTEXT_ATTR = "data-yoke-context";

export function projectContext(p: Project, selected: boolean): YokeContext {
  return {
    kind: "project",
    id: p.id,
    name: p.name,
    host: p.kitchen.host,
    kitchen: p.kitchen.name,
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
    chief_of_staff: `sous of ${kitchenLabel(p)}`,
    folder: p.folder,
    beads,
  };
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
