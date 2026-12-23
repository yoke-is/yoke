// Agent sessions from outside the swarm that the host connected to a project: the form that
// connects one, in Add agent, and their rows in the Agents panel. The core keeps the names and
// decides which are free (`session_members.rs`).

import { call, render, showNotice } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { isRemoteAgent, macName, plainSentence, plainWords, type Project, type UiError } from "../logic";
import { isGuestIn } from "../role";
import { SquareTerminal } from "lucide";
import { codeBlock } from "./codeSnippet";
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
const why = (e: unknown) => plainWords(call, e, { from: "the project's Mac", failed: "something went wrong." });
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
  if (err) showNotice(`Couldn't connect ${name}: ${why(err)}`);
}

async function disconnect(p: Project, name: string) {
  const err = await change("session_disconnect", p, name);
  if (err) showNotice(`Couldn't disconnect ${name}: ${why(err)}`);
}

function shellWord(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

/** The command is pasted on the Mac the session runs on. On this Mac, one for a project on another Mac
 *  reaches that Mac's inbox over ssh; on the project's own Mac (`there` picks it first) it needs no ssh. */
export function sessionSetup(p: Project, name: string, there = false): HTMLElement {
  const local = p.kitchen.host === "local";
  const runsOn = local ? null : h("select", { class: "session-runs-on" },
    h("option", { value: "here" }, "This Mac"),
    h("option", { value: "there" }, p.kitchen.host),
  );
  if (runsOn && there) runsOn.value = "there";
  const onHost = () => runsOn?.value === "there";
  const client = h("select", {},
    h("option", { value: "claude" }, "Claude Code"),
    h("option", { value: "codex" }, "Codex"),
  );
  const command = h("div", {});
  const where = h("p", { class: "help" });
  // Claude Code's default scope is the folder it runs in; `codex mcp add` writes the account's Codex config.
  const explain = () => {
    if (onHost()) {
      const host = h("strong", {}, p.kitchen.host);
      where.replaceChildren(...(client.value === "codex"
        ? ["Run this on ", host, `, in the account Yoke connects to there. Codex saves it for that account, so every Codex session there can use it as ${name}. Then restart Codex.`]
        : ["Run this in the session’s working folder on ", host, ", in the account Yoke connects to there. Then restart the client."]));
      return;
    }
    const overSsh = local ? [] : [` The session reaches the project on `, h("strong", {}, p.kitchen.host), ` through Yoke’s SSH connection.`];
    where.replaceChildren(...(client.value === "codex"
      ? [`Run this on this Mac, under your macOS account. Codex saves it for that account, so every Codex session there can use it as ${name}.`, ...overSsh, " Then restart Codex."]
      : ["Run this in the session’s working folder on this Mac.", ...overSsh, " Then restart the client."]));
  };
  client.addEventListener("change", explain);
  explain();
  const setup = h("div", { class: "session-setup" },
    runsOn ? h("label", {}, h("span", {}, "Session runs on"), runsOn) : null,
    h("label", {}, h("span", {}, "Session client"), client),
    where,
    command,
    local ? null : h("p", { class: "help" }, `${p.kitchen.host} needs Yoke in its Applications folder. If Yoke is installed elsewhere there, replace the app path before running the command.`),
  );
  let draw: (() => void) | null = null;
  client.addEventListener("change", () => draw?.());
  const show = (launch: string) => {
    const alias = shellWord(`yoke-${p.id}-${name}`.toLowerCase());
    draw = () => {
      const add = client.value === "codex" ? "codex mcp add" : "claude mcp add --transport stdio";
      command.replaceChildren(codeBlock(`${add} ${alias} -- ${launch}`));
    };
    draw();
  };
  let asked = 0;
  const ask = () => {
    const mine = ++asked;
    draw = null;
    command.textContent = "Finding the setup command…";
    // A failed call is the helper's path here, or the connection to the project's Mac; any other
    // refusal (Stop, a name) says why in the core's own words.
    void call<string>("session_launch", { project: p.id, name, ...(onHost() ? { there: true } : {}) }).then((launch) => { if (mine === asked) show(launch); }, (e: Partial<UiError> | undefined) => {
      if (mine !== asked) return;
      command.textContent = e?.kind && e.kind !== "failed" && e.message
        ? plainSentence(call, e, { from: p.kitchen.host, failed: "Yoke couldn't make the setup command." })
        : local
          ? "Couldn't find Yoke’s session helper path."
          : `Yoke couldn’t reach ${p.kitchen.host}, so it can’t make the setup command yet. Try again once it’s connected.`;
    });
  };
  runsOn?.addEventListener("change", () => { explain(); ask(); });
  ask();
  return setup;
}

/** Where a session connected from outside `p` is found again: a Mac's own chat opens from its row's
 *  menu, and a project kept on that Mac opens from the sidebar. Both list it under Sessions. */
const whereListed = (p: Project): string => isRemoteAgent(p)
  ? `To find it again, choose Open its chat in the ⋯ menu beside ${p.name} in the Agents panel. That chat’s Agents panel lists it under Sessions.`
  : `To find it again, open ${p.name} from the sidebar. Its Agents panel lists it under Sessions.`;

/** Add agent's form for a session the person already runs; `there`: on the project's own Mac. */
export function connectSessionForm(p: Project, there = false): HTMLFormElement {
  const name = h("input", { name: "session", "aria-label": "Name", autocomplete: "off", spellcheck: "false", maxlength: "40" });
  const add = h("button", { type: "submit", class: "btn primary" }, "Connect");
  const out = h("div", { class: "hire-status", role: "status" });
  const setup = h("div", { class: "session-setup-slot" });
  const say = (...c: (Node | string)[]) => out.replaceChildren(h("p", { class: "notice" }, ...c));
  const form = h(
    "form",
    { class: "hire", "aria-label": "Connect a session" },
    h("p", { class: "help" }, there ? `A session you run yourself on ${macName(p)}, such as Claude Code or Codex.` : "A session you run yourself, such as Claude Code or Codex."),
    h("label", {}, h("span", {}, "Name"), name),
    h("div", { class: "actions" }, add),
    out,
    setup,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const n = name.value.trim();
    if (!n || add.disabled) return;
    add.disabled = true;
    setup.replaceChildren();
    out.replaceChildren(h("p", { class: "muted" }, `Connecting ${n}…`));
    const err = await change("session_connect", p, n);
    add.disabled = false;
    if (err) return say(plainSentence(call, err, { from: "the project's Mac", failed: `Yoke couldn't connect ${n}.` }));
    name.value = "";
    const instructions = sessionSetup(p, n, there);
    const undo = button("Undo", async () => {
      const failed = await change("session_disconnect", p, n);
      if (!setup.contains(instructions)) return;
      if (!failed) setup.replaceChildren();
      say(failed ? plainSentence(call, failed, { from: "the project's Mac", failed: `Yoke couldn't disconnect ${n}.` }) : `Disconnected ${n}.`);
    }, "link");
    say(`Connected ${n}. ${!there ? "Agents in this project" : isRemoteAgent(p) ? `Agents on ${p.name}` : `Agents in ${p.name}`} can address it as @${n}. ${there ? `${whereListed(p)} ` : ""}`, undo);
    setup.replaceChildren(instructions);
  });
  return form;
}

/** The panel's Sessions group, the host's only; null when none is connected. */
export function sessionGroup(p: Project, openSetup: (name: string) => void): HTMLElement | null {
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
    list.length ? h("ul", { class: "agents" }, ...list.map((s) => row(p, s, openSetup))) : null,
    left ? h("p", { class: "note", role: "status" }, `Disconnected ${left}. `, button("Undo", () => void connect(p, left), "link")) : null,
  );
}

function row(p: Project, s: Session, openSetup: (name: string) => void): HTMLElement {
  const who = h("span", { class: "who", title: `${s.name}, a connected session. Yoke can't see its status.` }, h("span", { class: "kind" }, icon(SquareTerminal)), h("span", { class: "name" }, s.name));
  const key = `session:${p.id}:${s.name}`;
  const more = rowMenu(key, s.name, [
    focusKeyed(menuItem("Setup command", () => openSetup(s.name)), `${key}:setup`, key),
    withContext(menuItem("Disconnect", () => void disconnect(p, s.name)), controlContext(`Disconnect ${s.name} from ${p.name}`, p)),
  ], p);
  return h("li", { class: "agent" }, who, h("span", { class: "acts" }, focusKeyed(more.button, key)), more.menu);
}
