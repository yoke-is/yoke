// Project details' row for moving a project to its project server. The move itself, and who may make
// it, are the Rust core's (src-tauri/src/server_move.rs).
import { call, render, state } from "./app";
import { confirmDialog } from "./components/confirmDialog";
import { controlContext, withContext } from "./context";
import { button, focusKeyed, h } from "./dom";
import type { Project, UiError } from "./logic";
import { isGuestIn } from "./role";
import { moveQuestion, moveRow, type ServerMove } from "./serverMoveLogic";

const known = new Map<string, ServerMove>();
const asking = new Set<string>();
const moving = new Set<string>();
const failed = new Map<string, string>();

const redraw = (id: string) => { if (state.selected === id) render(); };

/** Ask where the project stands: when Project details opens, since its server is asked who made it. */
export function readServerMove(p: Project) {
  if (isGuestIn(p.id) || asking.has(p.id) || moving.has(p.id)) return;
  asking.add(p.id);
  call<ServerMove>("server_move_state", { id: p.id })
    .then((m) => {
      const before = JSON.stringify(known.get(p.id));
      known.set(p.id, m);
      if (JSON.stringify(m) !== before) redraw(p.id);
    })
    // Stopped, or its server is out of reach: who made it isn't known, so nothing new is offered.
    .catch(() => {})
    .finally(() => asking.delete(p.id));
}

async function move(p: Project) {
  if (moving.has(p.id)) return;
  moving.add(p.id);
  failed.delete(p.id);
  redraw(p.id);
  try {
    known.set(p.id, await call<ServerMove>("server_move", { id: p.id }));
  } catch (e) {
    failed.set(p.id, (e as UiError).message);
  } finally {
    moving.delete(p.id);
    if (failed.has(p.id)) readServerMove(p);
    redraw(p.id);
  }
}

/** The row's `dt` and `dd`, none when there is nothing to say to this person. */
export function serverMoveFact(p: Project): HTMLElement[] {
  const m = known.get(p.id);
  const row = isGuestIn(p.id) ? null : moveRow(m);
  if (!row) return [];
  const busy = moving.has(p.id);
  const ask = (from: HTMLElement) => {
    const q = moveQuestion(p.name, m?.state === "ready" ? m.people : 0);
    confirmDialog({ title: q.title, detail: q.detail, yes: "Move it for good", from, act: () => void move(p) });
  };
  const press = row.button ? focusKeyed(button(busy ? "Moving…" : row.button, () => ask(press!), "link server-move"), "server-move") : null;
  if (press) press.disabled = busy;
  const error = failed.get(p.id);
  return [
    h("dt", {}, "Project server"),
    h("dd", {}, row.text, press ? " " : null, press ? withContext(press, controlContext("Move this project's tasks, memories and chat to its project server, for good", p)) : null,
      error ? h("p", { class: "error", role: "alert" }, error) : null),
  ];
}
