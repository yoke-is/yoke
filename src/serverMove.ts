// Project details' row for moving a project to its project server. The move itself, and who may make
// it, are the Rust core's (src-tauri/src/server_move.rs).
import { call, render, state } from "./app";
import { confirmDialog } from "./components/confirmDialog";
import { controlContext, withContext } from "./context";
import { button, focusKeyed, h } from "./dom";
import type { Project, UiError } from "./logic";
import { isGuestIn } from "./role";
import { isShared } from "./room";
import { moveQuestion, moveRefusal, moveRow, type ServerMove } from "./serverMoveLogic";
import { connectionsRunning } from "./stopSignal";

const known = new Map<string, ServerMove>();
const asking = new Set<string>();
/** Pressed, and being checked before the person is asked. */
const checking = new Set<string>();
const moving = new Set<string>();
const failed = new Map<string, string>();

const redraw = (id: string) => { if (state.selected === id) render(); };

/** What each project's last read was made under: whether it was shared, and whether Yoke was running. */
const readAs = new Map<string, string>();

/** Ask where the project stands, for Project details while it is open: when it opens (`opened`), and
 * when sharing or Stop changes what the answer is. Its server is asked who made it, so not at each draw. */
export function readServerMove(p: Project, opened = false) {
  const as = `${isShared(p.id)} ${connectionsRunning()}`;
  if (isGuestIn(p.id) || asking.has(p.id) || moving.has(p.id) || (!opened && readAs.get(p.id) === as)) return;
  readAs.set(p.id, as);
  asking.add(p.id);
  call<ServerMove>("server_move_state", { id: p.id })
    .then((m) => {
      // A move pressed since then knows better.
      if (moving.has(p.id) || known.get(p.id)?.state === "moved") return;
      const before = JSON.stringify(known.get(p.id));
      known.set(p.id, m);
      if (JSON.stringify(m) !== before) redraw(p.id);
    })
    // Stopped, or its server is out of reach: who made it isn't known, so nothing new is offered.
    .catch(() => {})
    .finally(() => asking.delete(p.id));
}

/** Ask the person, naming who is let in now: the row may have been drawn a while ago. */
async function ask(p: Project, from: HTMLElement) {
  if (checking.has(p.id) || moving.has(p.id)) return;
  checking.add(p.id);
  failed.delete(p.id);
  redraw(p.id);
  try {
    const m = await call<ServerMove>("server_move_state", { id: p.id });
    known.set(p.id, m);
    const no = moveRefusal(p.name, m);
    if (no) confirmDialog({ ...no, from });
    else if (m.state === "ready" || m.state === "unfinished") {
      const q = moveQuestion(p.name, m.people);
      confirmDialog({ title: q.title, detail: q.detail, yes: "Move it for good", from, act: () => void move(p) });
    }
  } catch (e) {
    failed.set(p.id, (e as UiError).message);
  } finally {
    checking.delete(p.id);
    redraw(p.id);
  }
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
    if (failed.has(p.id)) readServerMove(p, true);
    redraw(p.id);
  }
}

/** The row's `dt` and `dd`, none when there is nothing to say to this person. */
export function serverMoveFact(p: Project): HTMLElement[] {
  const m = known.get(p.id);
  const row = isGuestIn(p.id) ? null : moveRow(m);
  if (!row) return [];
  const busy = moving.has(p.id) ? "Moving…" : checking.has(p.id) ? "Checking…" : "";
  const press = row.button ? focusKeyed(button(busy || row.button, () => void ask(p, press!), "link server-move"), "server-move") : null;
  if (press) press.disabled = !!busy;
  const error = failed.get(p.id);
  return [
    h("dt", {}, "Project server"),
    h("dd", {}, row.text, press ? " " : null, press ? withContext(press, controlContext("Move this project's tasks, memories and chat to its project server, for good", p)) : null,
      error ? h("p", { class: "error", role: "alert" }, error) : null),
  ];
}
