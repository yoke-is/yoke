// The toolbar's dialogs: Invite people's "Share the <name> project" (the project's room) and "Add agent" (a new Claude or
// Codex cook in the project's kitchen, or a bot in one of this Mac's Plow chats). Escape, a click
// outside or the close button closes them.
import { open as openFolder } from "@tauri-apps/plugin-dialog";
import { call, refreshProject, render, selectedProject, showNotice, state, type GuestView } from "../app";
import { agents, keepAgent } from "../agents";
import { linearForm } from "./linearDialog";
import { stopBoard } from "../board";
import { loadBots, resetTracker } from "../chat";
import { button, focusAgain, h } from "../dom";
import type { KitchenStatus, Project, UiError } from "../logic";
import { admittedOwner, isGuestIn, ownProjects } from "../role";
import { ownerLinks, ownerPeople } from "../guestOwner";
import { browserGuest } from "../platform";
import { failedWhileStopped } from "../stopLogic";
import { prepareInvite, roomFacts } from "../room";
import { AGENT_TYPES, guestHireText, heldHireText, type GuestHire, accountChoices, aliasFor, busyByAccount, andList, listCommand, listProblem, modelLabel, effortLabel, modelText, nextCookName, slugAlias, preselect, reachesPeople, setupFixText, signinText, type AgentType, type ChatList, type Hire, type HireBackend, type ModelOffer, type PickableAccount, type PlowChat, type SetupFix, type Signin } from "../addAgent";
import { instructionsCopy, type AgentInstructions } from "../instructionsLogic";
import { closeX } from "./closeX";
import { noteLatest } from "./team";
import { CLAUDE_POINTER, type ProjectAction } from "../teamLogic";
import { openIn } from "./msgMenu";
import { APP_NAME, type DesktopApp } from "../openInApp";
import { codeBlock } from "./codeSnippet";
import { startChatForm } from "./startChat";
import { agentTypeIcon } from "./agentTypeIcon";
import { Link, Plus, SquareTerminal } from "lucide";
import { icon } from "./icons";
import { connectSessionForm, sessionNames, sessionSetup } from "./sessionMembers";
import { jobsForm } from "./jobsDialog";
import { auditForm } from "./auditDialog";
import { autonomyForm } from "./autonomyDialog";

type Instructions = { kind: "instructions"; project: string; cook: string; shown: string; reset: boolean };
type Open = { kind: "invite" | "bots"; project: string; bead?: string; canvas?: string }
  | { kind: "session"; project: string; name: string }
  | { kind: "linear"; project: string }
  | { kind: "jobs"; project: string }
  | { kind: "audit"; project: string }
  | { kind: "autonomy"; project: string; cook: string; shown: string }
  | Instructions | null;
let open: Open = null;
/** The Add agent and instructions dialogs keep their element, and so what's typed, across renders. */
let botsEl: HTMLElement | null = null;
let instructionsEl: HTMLElement | null = null;
let sessionEl: HTMLElement | null = null;
let linearEl: HTMLElement | null = null;
let jobsEl: HTMLElement | null = null;
let auditEl: HTMLElement | null = null;
let autonomyEl: HTMLElement | null = null;
let invite: { open: Open; el: HTMLElement; body: HTMLElement } | null = null;
/** The control that opened the dialog, which gets focus back when it closes. */
let opener: HTMLElement | null = null;

/** What has focus, or else the control being clicked: WebKit doesn't focus a button on click. */
function noteOpener() {
  const at = document.activeElement;
  const clicked = window.event?.target;
  opener = at instanceof HTMLElement && at !== document.body ? at : clicked instanceof Element ? clicked.closest<HTMLElement>("button, select, a[href], input, textarea") : null;
}

/** `bead` and `canvas`: Invite people opened from that canvas of that card, so the link opens on it. */
export function openDialog(kind: "invite" | "bots", project: string, bead?: string, canvas?: string) {
  const guest = isGuestIn(project);
  if (guest && (browserGuest || !admittedOwner(project))) return;
  noteOpener();
  open = { kind, project, bead, canvas };
  botsEl = null;
  invite = null;
  render();
  const p = selectedProject();
  if (kind === "invite" && !guest && p?.id === project) prepareInvite(p);
}

/** An agent's instructions: edit its own, or with `reset`, give it the default from Settings. */
export function openInstructions(project: string, cook: string, shown: string, reset: boolean) {
  noteOpener();
  open = { kind: "instructions", project, cook, shown, reset };
  instructionsEl = null;
  invite = null;
  render();
}

/** The project's jobs: editable by the host and an admitted Owner, read by everyone else in it. */
export function openJobs(project: string) {
  noteOpener();
  open = { kind: "jobs", project };
  jobsEl = null;
  invite = null;
  render();
}

/** The project's audit log, for its host. */
export function openAudit(project: string) {
  if (isGuestIn(project)) return;
  noteOpener();
  open = { kind: "audit", project };
  auditEl = null;
  invite = null;
  render();
}

/** An agent's own autonomy, from its ⋯ menu: the owner's. */
export function openAutonomy(project: string, cook: string, shown: string) {
  noteOpener();
  open = { kind: "autonomy", project, cook, shown };
  autonomyEl = null;
  invite = null;
  render();
}

export function openSessionSetup(project: string, name: string) {
  noteOpener();
  open = { kind: "session", project, name };
  sessionEl = null;
  render();
  document.querySelector<HTMLSelectElement>(".dialog .session-setup select")?.focus();
}

export function openLinear(project: string) {
  if (isGuestIn(project)) return;
  noteOpener();
  open = { kind: "linear", project };
  linearEl = null;
  render();
  document.querySelector<HTMLInputElement>(".dialog .linear-form input")?.focus();
}

function clearLinear() {
  const key = linearEl?.querySelector("input");
  if (key) key.value = "";
  linearEl = null;
}

export function closeDialog() {
  clearLinear();
  if (!open) return;
  open = botsEl = instructionsEl = sessionEl = jobsEl = auditEl = autonomyEl = null;
  invite = null;
  const back = opener;
  opener = null;
  render();
  // Unless what closed it moved focus on purpose.
  if (back && (!document.activeElement || document.activeElement === document.body)) focusAgain(back);
}

// Capture: it runs before the live view's own Escape, which then sees the key handled.
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !open) return;
    // Escape in Add agent's rename field cancels the rename, not the dialog.
    if (e.target instanceof HTMLElement && e.target.matches("input.rename")) return;
    e.preventDefault();
    closeDialog();
  },
  true,
);

function modal(title: string, ...body: (Node | null)[]): HTMLElement {
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h("div", { class: "whats-new dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, closeX(closeDialog), h("h2", {}, title), ...body),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && closeDialog());
  return scrim;
}

export function dialogOverlay(): HTMLElement | null {
  const p = selectedProject();
  const guest = p && isGuestIn(p.id);
  const owner = p && !browserGuest ? admittedOwner(p.id) : null;
  // Everyone in a project may read its jobs; the form itself says who may change them. An
  // admitted Owner also invites people and adds agents, through the host's app.
  if (!open || !p || p.id !== open.project || (guest && open.kind !== "jobs" && ((open.kind !== "invite" && open.kind !== "bots") || !owner))) {
    invite = null;
    opener = null;
    clearLinear();
    return (open = null);
  }
  if (open.kind === "invite") {
    if (invite?.open !== open) {
      const body = h("div", {});
      invite = { open, body, el: modal(`Share the ${p.name} project`, body) };
    }
    const at = { room: p.id, name: p.name };
    invite.body.replaceChildren(...(owner ? [ownerPeople(at, owner.member), ownerLinks(at)] : [roomFacts(p, open.bead, open.canvas)]));
    return invite.el;
  }
  if (open.kind === "instructions") {
    const o = open;
    return (instructionsEl ??= modal(instructionsCopy(o.shown, o.reset, null).title, instructionsForm(p, o)));
  }
  if (open.kind === "linear") {
    const active = open;
    return (linearEl ??= modal(`Linear for ${p.name}`, linearForm(p, (tracker) => {
      const current = state.projects.find(q => q.id === p.id);
      if (current) current.task_tracker = tracker;
      if (state.selected === p.id) stopBoard();
      resetTracker(p);
      if (open === active) closeDialog();
      showNotice(`${p.name} now uses ${tracker === "linear" ? "Linear" : "Beads"} for tasks.`);
      void refreshProject(p.id);
    })));
  }
  if (open.kind === "jobs") return (jobsEl ??= modal(`Jobs in ${p.name}`, jobsForm(p)));
  if (open.kind === "audit") return (auditEl ??= modal(`Audit log for ${p.name}`, auditForm(p)));
  if (open.kind === "autonomy") return (autonomyEl ??= modal(`${open.shown}'s autonomy`, autonomyForm(p, open.cook, open.shown)));
  if (open.kind === "session") return (sessionEl ??= modal(`Set up ${open.name}`, sessionSetup(p, open.name)));
  return (botsEl ??= modal("Add agents", guest ? ownerAddAgentForm(p) : addAgentForm(p)));
}

/** An admitted Owner's Add agents: a Claude or Codex agent the host's app starts on the host's Mac,
 *  under the host's agent login, in the project's folder. Accounts, folders, models, sessions and
 *  Plow chats are the host's own, so they stay in the host's Add agents. */
function ownerAddAgentForm(p: Project): HTMLElement {
  const st = state.status.get(p.id);
  const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const taken = new Set<string>(["sous", "Concierge", p.chief ?? "", ...roster.map((a) => a.name)]);
  const name = h("input", { name: "cook", value: nextCookName(taken), "aria-label": "Name", autocomplete: "off", spellcheck: "false" });
  let backend: HireBackend = "claude";
  const tiles = AGENT_TYPES.flatMap((t) => {
    if (t.action.kind !== "hire") return [];
    const runtime = t.action.backend;
    const b = button([agentTypeIcon(t.key), h("span", { class: "label" }, t.label)], () => {
      backend = runtime;
      for (const x of tiles) x.setAttribute("aria-pressed", String(x === b));
      name.focus();
    }, "type-tile");
    b.setAttribute("aria-pressed", String(runtime === backend));
    return [b];
  });
  const add = h("button", { type: "submit", class: "btn primary" }, "Add");
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (text: string) => out.replaceChildren(h("p", { class: "notice" }, text));
  let busy = false;
  const form = h("form", { class: "hire", "aria-label": "New agent" }, h("label", {}, h("span", {}, "Name"), name), h("div", { class: "actions" }, add), out);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const n = name.value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) return say("A name is letters, digits, - or _, with no spaces.");
    busy = add.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, `Asking the host's Yoke to add ${n}…`));
    try {
      const r = await call<GuestHire>("guest_hire", { id: p.id, name: n, backend });
      taken.add(r.name);
      name.value = nextCookName(taken);
      say(guestHireText(r));
      // The request the host keeps is listed below at once, not only at the room's next change.
      if (r.state === "waiting") {
        const v = await call<GuestView | null>("guest_view").catch(() => null);
        if (v && state.joined?.room === v.room) state.joined.hires = v.hires;
      }
      drawHeld();
    } catch (err) {
      say(message(err));
    } finally {
      busy = add.disabled = false;
    }
  });
  // The new agents the host kept for their Approve, kept current while the dialog is open: the
  // host may answer at any time.
  const held = h("ul", { class: "held-agents", "aria-label": "Waiting for the host" });
  const drawHeld = () => {
    const hires = (state.joined?.room === p.id ? state.joined.hires : null) ?? [];
    held.replaceChildren(...hires.map((x) => h(
      "li",
      {},
      heldHireText(x),
      ...(x.state === "waiting" ? [] : [" ", button("Dismiss", () => void call("guest_dismiss", { id: p.id, msg: x.id }).then(() => {
        if (state.joined?.room === p.id) state.joined.hires = (state.joined.hires ?? []).filter((y) => y.id !== x.id);
        drawHeld();
      }), "link held-agent-dismiss")]),
    )));
  };
  drawHeld();
  // Stops once the dialog that was on screen has closed.
  let shown = false;
  const redraw = setInterval(() => {
    if (held.isConnected) shown = true;
    else if (shown) return clearInterval(redraw);
    drawHeld();
  }, 1000);
  return h(
    "div",
    { class: "add-agent" },
    h("p", { class: "help" }, `For ${p.name}. The host's Yoke starts it on their Mac and their agent login, and notes that you asked. While the host approves requests to their agents first, it waits for their approval.`),
    h("ul", { class: "agent-types", "aria-label": "Kinds of agent" }, ...tiles.map((t) => h("li", {}, t))),
    form,
    held,
  );
}

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));

/** The agent's instructions, loaded into a box to edit (or, for a reset, the default to save). */
function instructionsForm(p: Project, o: Instructions): HTMLElement {
  const lead = h("p", { class: "help" }, "Loading…");
  const box = h("textarea", { name: "instructions", rows: "12", "aria-label": `Instructions for ${o.shown}`, spellcheck: "false" });
  box.readOnly = true;
  const applies = h("p", { class: "help" });
  const save = h("button", { type: "submit", class: "btn primary" }, instructionsCopy(o.shown, o.reset, null).save);
  save.disabled = true;
  const out = h("p", { class: "hire-status", role: "status" });
  const form = h("form", { class: "instructions-form" }, lead, box, applies, h("div", { class: "row" }, save), out);
  void (async () => {
    try {
      const got = await call<AgentInstructions>("agent_instructions", { id: p.id, cook: o.cook });
      lead.textContent = instructionsCopy(o.shown, o.reset, got).lead;
      box.value = o.reset ? (await call<{ instructions: string }>("get_settings")).instructions : got.text;
      applies.textContent = got.locked ?? got.applies;
      // A reset saves the default as shown; only an edit is typed.
      box.readOnly = o.reset || !!got.locked;
      save.disabled = !!got.locked;
    } catch (e) {
      lead.textContent = `Couldn't load ${o.shown}'s instructions: ${message(e)}`;
    }
  })();
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    save.disabled = true;
    out.textContent = "Saving…";
    const done = o.reset
      ? call("agent_instructions_reset", { id: p.id, cook: o.cook })
      : call("agent_instructions_set", { id: p.id, cook: o.cook, text: box.value });
    done.then(
      () => {
        closeDialog();
        showNotice(`${o.reset ? `Reset ${o.shown}'s instructions to the default.` : `Saved ${o.shown}'s instructions.`} ${applies.textContent}`);
      },
      (e) => {
        out.textContent = `Couldn't save: ${message(e)}`;
        save.disabled = false;
      },
    );
  });
  return form;
}

/** Add agent: a tile per kind of agent; Claude and Codex start a cook here, Plow agent starts a chat or opens the chat picker. */
function addAgentForm(p: Project): HTMLElement {
  const advanced = h("details", { class: "advanced" }, h("summary", {}, "Advanced"), h("h3", {}, "Connect an existing chat"));
  // Plow's chat list loads only for someone who opens it.
  const showChats = () => advanced.open && !advanced.querySelector(".bots") && advanced.append(botsForm());
  advanced.addEventListener("toggle", showChats);
  const hireBox = h("div", { class: "hire-box" });
  const tiles: HTMLButtonElement[] = [];
  const reserved = new Set<string>();
  let addClaudeAccount: (() => void) | null = null;
  let currentHire: ReturnType<typeof hireForm> | null = null;
  const choose = (t: AgentType, tile: HTMLButtonElement) => {
    // Again on the chosen tile: keep what's typed in its form.
    if (t.action.kind === "hire" && tile.getAttribute("aria-pressed") === "true") return;
    for (const x of tiles) x.setAttribute("aria-pressed", String(x === tile));
    if (t.action.kind === "hire") {
      currentHire = hireForm(p, t.label, t.action.backend, reserved);
      hireBox.replaceChildren(currentHire.el);
      hireBox.querySelector("input")?.focus();
    } else if (t.action.kind === "plow") {
      // A chat started here is added to the list under Advanced: draw that list again.
      const fresh = () => advanced.querySelector(".bots")?.replaceWith(botsForm());
      hireBox.replaceChildren(startChatForm(fresh));
      advanced.open = true;
      showChats();
      hireBox.querySelector("input")?.focus();
    } else if (t.action.kind === "app") {
      hireBox.replaceChildren(openAppRow(t.action.app, `${t.label} can't join this chat yet. Use it in its own app:`, `Open ${APP_NAME[t.action.app]}`));
    }
  };
  const tile = (t: AgentType) => {
    const b = button(
      [agentTypeIcon(t.key), h("span", { class: "label" }, t.label), ...(t.action.kind === "app" || t.action.kind === "soon" ? [h("span", { class: "blurb" }, t.action.kind === "app" ? "Own app" : "Planned")] : [])],
      () => choose(t, b),
      `type-tile type-${t.action.kind}`,
    );
    b.setAttribute("aria-description", t.blurb);
    if (t.action.kind === "hire" && t.action.backend === "claude") addClaudeAccount = () => {
      choose(t, b);
      currentHire?.startSignin();
    };
    if (t.action.kind === "soon") b.disabled = true;
    else tiles.push(b);
    return h("li", {}, b);
  };
  const kinds = AGENT_TYPES.map(tile);
  if (p.kitchen.host === "local" && addClaudeAccount) {
    const mark = agentTypeIcon("claude");
    mark.append(icon(Plus, 12));
    mark.classList.add("account-icon");
    const accountTile = button(
      [mark, h("span", { class: "label" }, "Claude account"), h("span", { class: "blurb" }, "Sign in")],
      addClaudeAccount,
      "type-tile type-account",
    );
    accountTile.setAttribute("aria-label", "Claude account: Sign in");
    accountTile.setAttribute("aria-description", "Sign in to another plan");
    kinds.push(h("li", {}, accountTile));
  }
  const session = button(
    [h("span", { class: "product-icon" }, icon(SquareTerminal, 22)), h("span", { class: "label" }, "Session"), h("span", { class: "blurb" }, "Connect")],
    () => {
      if (session.getAttribute("aria-pressed") === "true") return;
      for (const x of tiles) x.setAttribute("aria-pressed", String(x === session));
      hireBox.replaceChildren(connectSessionForm(p));
      hireBox.querySelector("input")?.focus();
    },
    "type-tile type-session",
  );
  session.setAttribute("aria-description", "Connect a session you run yourself");
  tiles.push(session);
  kinds.push(h("li", {}, session));
  return h(
    "div",
    { class: "add-agent" },
    h("p", { class: "help" }, `For ${p.name}.`),
    h("ul", { class: "agent-types", "aria-label": "Kinds of agent" }, ...kinds),
    h("details", { class: "agent-type-help" }, h("summary", {}, "About"), h("dl", {}, ...AGENT_TYPES.flatMap(t => [h("dt", {}, t.label), h("dd", {}, t.blurb)]))),
    hireBox,
    advanced,
  );
}

/** Name and folder for a new cook, then `agent_hire`: what it came to shows below. */
function hireForm(p: Project, label: string, backend: HireBackend, reserved: Set<string>): { el: HTMLElement; startSignin: () => void } {
  const st = state.status.get(p.id);
  const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const taken = new Set(roster.flatMap((a) => [a.name, agents.aliases[p.id]?.[a.name] ?? ""]));
  for (const pending of [...reserved, ...sessionNames(p.id)]) taken.add(pending);
  for (const project of ownProjects()) {
    for (const handle of [project.chief || "Concierge", project.name, slugAlias(project.name)]) taken.add(handle);
  }
  const name = h("input", { name: "cook", value: nextCookName(taken), "aria-label": "Name", autocomplete: "off", spellcheck: "false" });
  const folder = h("input", { name: "folder", value: p.folder, "aria-label": "Working folder", autocomplete: "off", spellcheck: "false" });
  // A folder picker only for this Mac: it can't browse another Mac's disk.
  const pick = p.kitchen.host === "local"
    ? button("Choose…", async () => {
        const dir = await openFolder({ directory: true, multiple: false, defaultPath: folder.value || undefined });
        if (typeof dir === "string") folder.value = dir;
      }, "btn")
    : null;
  const add = h("button", { type: "submit", class: "btn primary" }, "Add");
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (...c: (Node | string)[]) => out.replaceChildren(h("p", { class: "notice" }, ...c));
  // Host setup's own step, run from here: the person types no command. Once a newer result has
  // replaced its row, the step's outcome is old news and changes nothing.
  const fixButton = (step: SetupFix) => {
    const t = setupFixText(step);
    const why = h("p", { class: "notice" });
    const b = button(t.label, async () => {
      b.disabled = true;
      b.textContent = t.busy;
      try {
        await call("setup_install", { step });
        if (row.isConnected) say(t.done);
      } catch (e) {
        if (!row.isConnected) return;
        // The button stays, so the person can try the step again.
        why.textContent = `${t.label} didn't work: ${(e as UiError).message}`;
        b.disabled = false;
        b.textContent = t.label;
        if (!why.isConnected) row.before(why);
      }
    }, "btn");
    const row = h("div", { class: "actions" }, b);
    return row;
  };
  // Saved accounts live in this Mac's Keychain and folders: a cook on another Mac runs on its own login.
  const account = p.kitchen.host === "local" ? accountPicker(backend) : null;
  const model = modelPicker(p, backend);
  const form = h(
    "form",
    { class: "hire", "aria-label": `New ${label} agent` },
    h("label", {}, h("span", {}, "Name"), name),
    h("label", {}, h("span", {}, "Working folder"), h("span", { class: "row" }, folder, pick)),
    account?.el ?? null,
    model.el,
    h("div", { class: "actions" }, add),
    out,
  );
  if (backend === "codex") form.append(openAppRow("codex", "Or use Codex in its own app:", "Open the Codex app"));
  if (backend === "claude" && p.kitchen.host === "local") void offerClaudePointer(p, form);
  let busy = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const n = name.value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) return say("A name is letters, digits, - or _, with no spaces.");
    busy = add.disabled = true;
    // A different runtime form may open before this request or status refresh settles.
    reserved.add(n);
    out.replaceChildren(h("p", { class: "muted" }, `Adding ${n}…`));
    try {
      const on = account?.chosen() ?? null;
      const chosen = model.chosen();
      const r = await call<Hire>("agent_hire", { id: p.id, name: n, folder: folder.value.trim(), backend, ...(on ? { account: on.id } : {}), ...chosen });
      const how = modelText(chosen.model, chosen.effort);
      if (r.state === "hired") {
        // Added on purpose: auto-retire leaves it be until the human says otherwise.
        keepAgent(p.id, n, true);
        void refreshProject(p.id);
        taken.add(n);
        name.value = nextCookName(taken);
        say(`Added ${n}${on ? ` on ${on.text}` : ""}${how ? ` (${how})` : ""}. It's starting up and shows under Agents when it's ready.`);
      } else {
        reserved.delete(n);
        out.replaceChildren(h("p", { class: "notice" }, r.message), ...r.commands.map((c) => codeBlock(c)), r.setup ? fixButton(r.setup) : "");
      }
    } catch (e) {
      reserved.delete(n);
      say((e as UiError).message);
    } finally {
      busy = add.disabled = false;
    }
  });
  return { el: form, startSignin: () => account?.start() };
}

/** For a Claude agent in a folder with only AGENTS.md: one button writes a CLAUDE.md pointing at it,
 * logged in the project's chat with Undo. Shown only when Yoke finds that folder so. */
async function offerClaudePointer(p: Project, form: HTMLElement) {
  try {
    if (!(await call<boolean>("claude_pointer_offer", { id: p.id }))) return;
  } catch {
    return;
  }
  const note = h("p", { class: "help" }, CLAUDE_POINTER.why);
  const write = button(CLAUDE_POINTER.button, async () => {
    write.disabled = true;
    write.textContent = CLAUDE_POINTER.busy;
    try {
      await call<ProjectAction>("point_claude_md", { id: p.id });
      row.replaceChildren(h("p", { class: "notice" }, CLAUDE_POINTER.done));
      void noteLatest(p.id);
    } catch (e) {
      note.textContent = message(e);
      write.disabled = false;
      write.textContent = CLAUDE_POINTER.button;
    }
  }, "btn");
  const row = h("div", { class: "claude-pointer" }, note, h("div", { class: "actions" }, write));
  form.querySelector(".actions")?.before(row);
}

/** Add agent's model and effort: the runtime's own default unless the person picks one. The
 * project's last choice for this runtime is picked to start with. */
function modelPicker(p: Project, backend: HireBackend): { el: HTMLElement; chosen: () => { model?: string; effort?: string } } {
  const model = h("select", { name: "model", "aria-label": "Model" }, h("option", { value: "" }, "Default"));
  const effort = h("select", { name: "effort", "aria-label": "Effort" }, h("option", { value: "" }, "Default"));
  void call<ModelOffer | null>("agent_models", { id: p.id, backend })
    .then((o) => {
      if (!o || !Array.isArray(o.models) || !Array.isArray(o.efforts)) return;
      model.append(...o.models.map((m) => h("option", { value: m }, modelLabel(m))));
      effort.append(...o.efforts.map((e) => h("option", { value: e }, effortLabel(e))));
      if (o.saved.model && o.models.includes(o.saved.model)) model.value = o.saved.model;
      if (o.saved.effort && o.efforts.includes(o.saved.effort)) effort.value = o.saved.effort;
    })
    // Without the list the runtime's defaults are still offered.
    .catch(() => {});
  const el = h("div", { class: "row model-pick" }, h("label", {}, h("span", {}, "Model"), model), h("label", {}, h("span", {}, "Effort"), effort));
  return { el, chosen: () => ({ ...(model.value ? { model: model.value } : {}), ...(effort.value ? { effort: effort.value } : {}) }) };
}

/** Agents with work on each account, across this Mac's kitchens as last refreshed. */
function busyOnThisMac(): Record<string, number> {
  const local = state.projects
    .filter((p) => p.kitchen.host === "local")
    .map((p) => state.status.get(p.id))
    .filter((st): st is KitchenStatus => typeof st === "object" && st !== null && "agents" in st);
  return busyByAccount(local);
}

/** The picker whose sign-in the backend's one session belongs to now. */
let signinOwner: object | null = null;

/** Add agent's "Account" row: which subscription the new cook runs on, and an in-app sign-in
 * to add one. Nothing is chosen for the person: the picker starts on the account with the most
 * headroom, and Add confirms it. */
function accountPicker(backend: HireBackend): { el: HTMLElement; start: () => void; chosen: () => { id: string; text: string } } {
  const select = h("select", { name: "account", "aria-label": "Account" });
  const panel = h("div", { class: "signin", role: "status" });
  const nowSec = () => Math.floor(Date.now() / 1000);
  // A pick the person made stays picked when the list refreshes.
  let touched = false;
  select.addEventListener("change", () => (touched = true));
  const show = (accounts: PickableAccount[], pick?: string) => {
    const keep = touched ? select.value : undefined;
    const choices = accountChoices(accounts, backend, nowSec());
    select.replaceChildren(
      ...choices.map((c) => {
        const o = h("option", { value: c.id }, c.disabled ? `${c.text} (${c.disabled})` : c.text);
        o.disabled = c.disabled !== null;
        return o;
      }),
    );
    const usable = (id?: string) => id !== undefined && choices.some((c) => c.id === id && !c.disabled);
    select.value = usable(pick) ? pick! : usable(keep) ? keep! : preselect(choices, accounts, nowSec(), busyOnThisMac());
  };
  const fill = async (pick?: string) => {
    let accounts: PickableAccount[] = [];
    try {
      const listed = await call<PickableAccount[] | null>("accounts_list");
      if (Array.isArray(listed)) accounts = listed;
    } catch {
      // This Mac's own login is still offered.
    }
    show(accounts, pick);
  };
  // This Mac's login until the saved accounts load.
  show([]);
  void fill();

  // One sign-in at a time; `gen` tells a late answer from an earlier one apart from the current.
  let gen = 0;
  let active = false;
  let timer: number | undefined;
  let polling = false;
  /** Polls in a row that failed; past `MAX_MISSES` the sign-in shows as failed. */
  let misses = 0;
  const MAX_MISSES = 5;
  const me = {};
  const signIn = button(`Sign in to another ${backend === "claude" ? "Claude" : "ChatGPT"} account…`, () => begin(), "btn");
  const settle = () => {
    if (signinOwner === me) signinOwner = null;
    active = false;
    signIn.disabled = false;
    window.clearInterval(timer);
    timer = undefined;
  };
  /** Run a sign-in command and draw its answer, unless a newer sign-in or a cancel came since.
   * With `transient`, an error is skipped (the next poll asks again) instead of ending it. */
  const act = async (cmd: string, args: Record<string, unknown> = {}, transient = false) => {
    const mine = gen;
    let s: Signin;
    try {
      s = await call<Signin>(cmd, args);
      if (transient) misses = 0;
    } catch (e) {
      if (transient && ++misses < MAX_MISSES) return;
      // Told it ended, so it must end: stop a backend session that may still be running.
      if (transient && mine === gen && signinOwner === me) void call("account_signin_cancel").catch(() => {});
      s = { state: "failed", provider: backend, message: (e as UiError).message };
    }
    if (mine === gen && active && s && typeof s === "object" && "state" in s) draw(s);
  };
  const poll = () => {
    // The dialog closed or another tile was chosen mid-sign-in: stop it, so nothing waits on a
    // browser tab no one sees and no signed-in token is left unsaved. A newer picker's sign-in
    // is left alone.
    if (!panel.isConnected) {
      gen++;
      const mine = signinOwner === me;
      settle();
      if (mine) void call("account_signin_cancel").catch(() => {});
      return;
    }
    // One poll at a time, so an older answer can't land after a newer one.
    if (polling) return;
    polling = true;
    void act("account_signin_poll", {}, true).finally(() => (polling = false));
  };
  function begin() {
    gen++;
    settle();
    const mine = gen;
    active = true;
    signIn.disabled = true;
    signinOwner = me;
    misses = 0;
    shown = "";
    // Polling starts once the backend has the session, and only for this sign-in; a dialog
    // closed while it started stops it at once.
    void act("account_signin_start", { provider: backend }).then(() => {
      if (mine !== gen || !active) return;
      if (!panel.isConnected) return poll();
      timer = window.setInterval(poll, 1000);
    });
  }
  const cancel = () => {
    gen++;
    const mine = signinOwner === me;
    settle();
    if (mine) void call("account_signin_cancel").catch(() => {});
    shown = "";
    panel.replaceChildren();
  };

  /** What the panel shows now, so a poll with nothing new leaves typing and "Link copied" alone. */
  let shown = "";
  function draw(s: Signin) {
    const key = s.state === "open" ? `open ${s.url} ${s.code}` : s.state;
    if (key === shown && (s.state === "open" || s.state === "needs_name" || s.state === "starting")) return;
    shown = key;
    const note = h("p", { class: s.state === "failed" ? "notice" : "muted" }, signinText(s));
    const cancelBtn = button("Cancel", cancel, "btn");
    switch (s.state) {
      case "idle":
        settle();
        shown = "";
        return panel.replaceChildren();
      case "starting":
        return panel.replaceChildren(note, h("div", { class: "row" }, cancelBtn));
      case "open": {
        const copyLabel = document.createTextNode("Copy link");
        const copy = button([icon(Link, 14), copyLabel], () => {
          void navigator.clipboard.writeText(s.url).then(() => (copyLabel.data = "Link copied"), () => (copyLabel.data = "Couldn't copy"));
        }, "btn link-action");
        const open = button("Open in browser", () => void call("open_url", { url: s.url }).catch(() => (open.textContent = "Couldn't open: copy the link")), "btn primary");
        const parts: Node[] = [note];
        if (s.code) parts.push(h("p", { class: "device-code", "aria-label": "One-time code" }, s.code));
        parts.push(h("div", { class: "row" }, open, copy, cancelBtn));
        if (s.provider === "claude") {
          const code = h("input", { name: "signin-code", "aria-label": "Code from the sign-in page", autocomplete: "off", spellcheck: "false", placeholder: "Code, if the page shows one" });
          const send = button("Send code", () => {
            if (!code.value.trim()) return code.focus();
            const mine = gen;
            void call("account_signin_code", { code: code.value }).then(
              () => {
                send.textContent = "Code sent";
                if (mine === gen && active) poll();
              },
              (e) => (send.textContent = failedWhileStopped(e, "Couldn't send: try again")),
            );
          }, "btn");
          parts.push(h("div", { class: "row" }, code, send));
        }
        return panel.replaceChildren(...parts);
      }
      case "needs_name": {
        // Polling goes on, only to notice the dialog closing (see `poll`).
        const label = h("input", { name: "signin-label", "aria-label": "Account name", autocomplete: "off", placeholder: "e.g. you@example.com" });
        const save = button("Save account", () => (label.value.trim() ? void act("account_signin_name", { label: label.value }) : label.focus()), "btn primary");
        return panel.replaceChildren(note, h("div", { class: "row" }, label, save, cancelBtn));
      }
      case "saved":
        settle();
        void fill(s.account.id);
        return panel.replaceChildren(note);
      case "failed":
        settle();
        return panel.replaceChildren(note, h("div", { class: "row" }, button("Try again", begin, "btn")));
    }
  }

  const el = h("div", { class: "account-pick" }, h("label", {}, h("span", {}, "Account"), select), h("div", { class: "row" }, signIn), panel);
  return {
    el,
    start: () => { if (!active) begin(); },
    chosen: () => ({ id: select.value, text: select.selectedOptions[0]?.textContent?.replace(/ · \d+% used$/, "") ?? select.value }),
  };
}

/** A line under a tile's form that opens that agent's desktop app. */
function openAppRow(app: DesktopApp, say: string, label: string): HTMLElement {
  return h("p", { class: "help open-app" }, `${say} `, button(label, () => void openIn(app, null), "btn"));
}

type Bots = { aliases: Record<string, string>; plow_home: string | null };
type Listed = ChatList | { state: "error"; message: string } | null;

/** Bots reached through Plow chats: pick one of this Mac's Plow chats, rename or remove it. */
function botsForm(): HTMLElement {
  const box = h("div", { class: "bots" });
  const name = h("input", { name: "alias", placeholder: "grok", "aria-label": "Name", autocomplete: "off" });
  const chat = h("input", { name: "chat", placeholder: "cht_…", "aria-label": "Chat ID", autocomplete: "off", spellcheck: "false" });
  const manual = h("form", { class: "row" }, name, chat, h("button", { type: "submit", class: "btn primary" }, "Add"));
  let bots: Bots | null = null;
  let listed: Listed = null;
  let showManual = false;
  let renaming = "";
  let saving = false;
  let note = "";
  /** The "Other chats" section is open, and the chat with people awaiting a yes. */
  let othersOpen = false;
  let confirming = "";

  const chatOf = (uid: string) => (listed?.state === "ready" ? listed.chats.find((c) => c.uid === uid) : undefined);
  const addedRow = ([alias, uid]: [string, string]) => {
    const label = renaming === alias ? renameField(alias) : button(`@${alias}`, () => ((renaming = alias), draw()), "alias");
    if (renaming !== alias) label.title = "Rename";
    const c = chatOf(uid);
    const reach = c?.kind === "people" ? h("span", { class: "reaches" }, `Reaches ${andList(c.people)}`) : "";
    return h("li", {}, label, h("span", { class: "chat-name" }, c?.name ?? "", reach), button("Remove", () => void save(() => call("remove_bot_alias", { alias }), `Removed @${alias}.`), "danger"));
  };
  const renameField = (alias: string) => {
    const input = h("input", { class: "rename", value: alias, "aria-label": `New name for @${alias}`, autocomplete: "off", spellcheck: "false" });
    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      renaming = "";
      const to = input.value.replace(/^@/, "").trim().toLowerCase();
      if (!to || to === alias) return draw();
      void save(() => call("rename_bot_alias", { from: alias, to }), `Renamed @${alias} to @${to}.`);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        done = true;
        renaming = "";
        draw();
        [...box.querySelectorAll<HTMLElement>("button.alias")].find((b) => b.textContent === `@${alias}`)?.focus();
      }
    });
    // A field taken away with the dialog saves nothing.
    input.addEventListener("blur", () => input.isConnected && commit());
    queueMicrotask(() => input.isConnected && (input.focus(), input.select()));
    return input;
  };
  const add = (c: PlowChat) => {
    if (!bots || saving) return;
    confirming = "";
    const alias = aliasFor(c, Object.keys(bots.aliases));
    void save(() => call("set_bot_alias", { alias, chat: c.uid }), `Added @${alias}. Click its name below to rename it.`);
  };
  const pick = (c: PlowChat, addedAs: string | undefined) => {
    const row = button(
      [h("span", { class: "chat-name" }, c.name), h("span", { class: "members" }, c.members.join(", ")), h("span", { class: "state" }, addedAs ? `Added as @${addedAs}` : "Add")],
      () => {
        if (addedAs) return;
        // A chat with people in it is added only once the user says yes to reaching them.
        if (c.kind === "people") {
          confirming = c.uid;
          draw();
          // The question takes focus once, on its safe answer.
          return box.querySelector<HTMLElement>(".confirm .cancel")?.focus();
        }
        add(c);
      },
      addedAs ? "pick added" : "pick",
    );
    row.disabled = !!addedAs;
    const ask =
      confirming === c.uid && !addedAs
        ? h(
            "div",
            { class: "confirm", role: "alert" },
            h("p", {}, reachesPeople(c)),
            h("div", { class: "row" }, button("Cancel", () => ((confirming = ""), draw()), "btn cancel"), button("Add anyway", () => add(c), "btn primary")),
          )
        : "";
    return h("li", {}, row, ask);
  };
  const others = (chats: PlowChat[], byChat: Map<string, string>) => {
    if (!chats.length) return "";
    const d = h(
      "details",
      { class: "other-chats" },
      h("summary", {}, `Other chats (${chats.length})`),
      h("p", { class: "help" }, "Chats with people in them, and your chat with just you. Messages you @ to a chat reach whoever is in it."),
      h("ul", { class: "chat-picks", "aria-label": "Other chats" }, ...chats.map((c) => pick(c, byChat.get(c.uid)))),
    ) as HTMLDetailsElement;
    d.open = othersOpen;
    d.addEventListener("toggle", () => (othersOpen = d.open));
    return d;
  };

  const draw = () => {
    const added = Object.entries(bots?.aliases ?? {});
    const byChat = new Map(added.map(([a, c]) => [c, a]));
    const problem = listed && listProblem(listed);
    const ready = listed?.state === "ready" ? listed.chats : [];
    box.replaceChildren(
      h("p", { class: "help" }, "Pick a Plow chat that has an agent in it. You can then talk to it in any chat by typing @name."),
      !listed
        ? h("p", { class: "muted" }, "Looking for your Plow chats…")
        : problem
          ? h("div", { role: "status" }, h("p", { class: "notice" }, problem.text, " ", button("Try again", () => void list(), "link")), problem.command ? codeBlock(problem.command) : "")
          : h("ul", { class: "chat-picks", "aria-label": "Agents in your Plow chats" }, ...ready.filter((c) => c.kind === "agent").map((c) => pick(c, byChat.get(c.uid)))),
      listed ? others(ready.filter((c) => c.kind !== "agent"), byChat) : "",
      added.length ? h("h3", {}, "Added") : "",
      added.length ? h("ul", { class: "aliases" }, ...added.map(addedRow)) : "",
      showManual
        ? h(
            "div",
            { class: "manual" },
            h(
              "p",
              { class: "help" },
              "For a chat that isn't listed, run this in Terminal and copy the chat's \"uid\" (it starts with cht_). Give it a name to type after @.",
            ),
            codeBlock(listCommand(bots?.plow_home ?? null)),
            manual,
          )
        : button("Enter a chat ID manually", () => ((showManual = true), draw()), "link"),
      note ? h("p", { class: "notice", role: "status" }, note) : "",
    );
  };
  const load = async () => {
    try {
      bots = (await call<{ bots: Bots }>("get_settings")).bots;
    } catch (e) {
      note = `Can't load your agents: ${(e as UiError).message}`;
      bots = { aliases: {}, plow_home: null };
    }
    draw();
  };
  const list = async () => {
    listed = null;
    confirming = "";
    draw();
    try {
      listed = await call<ChatList>("list_plow_chats");
    } catch (e) {
      listed = { state: "error", message: (e as UiError).message };
    }
    draw();
  };
  const save = async (f: () => Promise<unknown>, done: string) => {
    saving = true;
    try {
      await f();
      note = done;
      void loadBots();
      return true;
    } catch (e) {
      note = (e as UiError).message;
      return false;
    } finally {
      await load();
      saving = false;
    }
  };
  manual.addEventListener("submit", (e) => {
    e.preventDefault();
    const alias = name.value.replace(/^@/, "").trim().toLowerCase();
    void save(() => call("set_bot_alias", { alias: name.value, chat: chat.value }), `Added @${alias}.`).then((ok) => ok && ((name.value = ""), (chat.value = "")));
  });
  draw();
  void load();
  void list();
  return box;
}
