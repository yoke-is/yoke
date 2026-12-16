// Agent sessions from outside the swarm that the host connected to a project: the form that
// connects one, in Add agent, and their rows in the Agents panel. The core keeps the names and
// decides which are free (`session_members.rs`).

import { call, render, showNotice } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { isGuestIn } from "../role";
import { SquareTerminal } from "lucide";
import { icon } from "./icons";
import { menuItem, rowMenu } from "./rowMenu";

interface Session {
  name: string;
  by: string;
  at: number;
}

/** Project id → its connected sessions, once read. */
const sessions = new Map<string, Session[]>();
const reading = new Set<string>();
/** The session disconnected last, offered back in the panel. */
let gone: { project: string; name: string } | null = null;

export const sessionNames = (project: string): string[] => (sessions.get(project) ?? []).map((s) => s.name);

/** Reads a project's sessions once. A failed read is tried again at the next draw. */
async function read(project: string) {
  if (reading.has(project)) return;
  reading.add(project);
  try {
    const list = await call<Session[] | null>("session_members", { id: project });
    // One connected meanwhile came back with a newer list.
    if (!sessions.has(project)) sessions.set(project, list ?? []);
    if (list?.length) render();
  } catch (e) {
    console.warn("yoke: connected sessions", e);
  } finally {
    reading.delete(project);
  }
}

async function change(cmd: "session_connect" | "session_disconnect", p: Project, name: string): Promise<UiError | null> {
  try {
    sessions.set(p.id, await call<Session[]>(cmd, { id: p.id, name }));
    gone = cmd === "session_disconnect" ? { project: p.id, name } : null;
    render();
    return null;
  } catch (e) {
    return e as UiError;
  }
}

async function connect(p: Project, name: string) {
  const err = await change("session_connect", p, name);
  if (err) showNotice(`Couldn't connect ${name}: ${err.message}`);
}

async function disconnect(p: Project, name: string) {
  const err = await change("session_disconnect", p, name);
  if (err) showNotice(`Couldn't disconnect ${name}: ${err.message}`);
}

/** Add agent's form for a session the person already runs: its name is all Yoke needs. */
export function connectSessionForm(p: Project): HTMLFormElement {
  const name = h("input", { name: "session", "aria-label": "Name", autocomplete: "off", spellcheck: "false", maxlength: "40" });
  const add = h("button", { type: "submit", class: "btn primary" }, "Connect");
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (...c: (Node | string)[]) => out.replaceChildren(h("p", { class: "notice" }, ...c));
  const form = h(
    "form",
    { class: "hire", "aria-label": "Connect a session" },
    h("p", { class: "help" }, "A session you run yourself, such as Claude Code or Codex."),
    h("label", {}, h("span", {}, "Name"), name),
    h("div", { class: "actions" }, add),
    out,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const n = name.value.trim();
    if (!n || add.disabled) return;
    add.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, `Connecting ${n}…`));
    const err = await change("session_connect", p, n);
    add.disabled = false;
    if (err) return say(err.message);
    name.value = "";
    const undo = button("Undo", async () => {
      const failed = await change("session_disconnect", p, n);
      say(failed ? failed.message : `Disconnected ${n}.`);
    }, "link");
    say(`Connected ${n}. It can message agents here, and they can message it as @${n}. `, undo);
  });
  return form;
}

/** The panel's Sessions group, the host's only; null when none is connected. */
export function sessionGroup(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  const list = sessions.get(p.id);
  if (!list) {
    void read(p.id);
    return null;
  }
  const left = gone?.project === p.id ? gone.name : null;
  if (!list.length && !left) return null;
  return h(
    "section",
    { class: "session-group" },
    h("h2", {}, "Sessions"),
    list.length ? h("ul", { class: "agents" }, ...list.map((s) => row(p, s))) : null,
    left ? h("p", { class: "note", role: "status" }, `Disconnected ${left}. `, button("Undo", () => void connect(p, left), "link")) : null,
  );
}

function row(p: Project, s: Session): HTMLElement {
  const who = h("span", { class: "who", title: `${s.name}, a connected session. Yoke can't see its status.` }, h("span", { class: "kind" }, icon(SquareTerminal)), h("span", { class: "name" }, s.name));
  const more = rowMenu(`session:${p.id}:${s.name}`, s.name, [withContext(menuItem("Disconnect", () => void disconnect(p, s.name)), controlContext(`Disconnect ${s.name} from ${p.name}`, p))], p);
  return h("li", { class: "agent" }, who, h("span", { class: "acts" }, more.button), more.menu);
}
