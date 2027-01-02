// The toolbar's dialogs: Invite people's "Share the <name> project" (the project's room) and "Add agent" (a new Claude or
// Codex cook in the project's kitchen, or a bot in one of this Mac's Plow chats). Escape, a click
// outside or the close button closes them.
import { open as openFolder } from "@tauri-apps/plugin-dialog";
import { call, refreshProject, render, selectedProject, setMode, showNotice, state, type GuestView } from "../app";
import { focusSettingsSection } from "../settings";
import { OTHER_MACS, openMacSetup } from "./macsSection";
import { agents, keepAgent } from "../agents";
import { linearForm } from "./linearDialog";
import { stopBoard } from "../board";
import { loadBots, resetTracker } from "../chat";
import { button, focusAgain, focusKeyed, h, keepingFocus, onLeave } from "../dom";
import { holdForPress } from "../pressHold";
import { noAgentsYet } from "./noAgents";
import { isRemote, isRemoteAgent, withoutAgents, type KitchenStatus, type Project, type UiError } from "../logic";
import { callOwner, admittedOwner, isGuestIn, joinedIn, ownProjects } from "../role";
import { ownerLinks, ownerPeople } from "../guestOwner";
import { browserGuest } from "../platform";
import { prepareInvite, roomFacts, shareAs, type RoomRole } from "../room";
import { withSettingsLinks } from "../settingsLink";
import { AGENT_TYPES, guestHireText, heldHireText, folderLabel, ownAgentHelp, ownAgentStarted, ownSigninText, signinText, whoseMac, type CodexAccounts, type GuestHire, accountChoices, aliasFor, busyByAccount, andList, listCommand, listProblem, modelLabel, effortLabel, modelText, nextCookName, slugAlias, preselect, reachesPeople, setupFixText, type AgentType, type ChatList, type Hire, type HireBackend, type ModelOffer, type PickableAccount, type PlowChat, type SetupFix } from "../addAgent";
import { instructionsCopy, type AgentInstructions } from "../instructionsLogic";
import { stopOutcome } from "../nodeAgentsLogic";
import { closeX } from "./closeX";
import { noteLatest } from "./team";
import { offerActions, type OwnerOffer } from "../ownerAgentsLogic";
import { CLAUDE_POINTER, type ProjectAction } from "../teamLogic";
import { controlInUse } from "./controlInUse";
import { openIn } from "./msgMenu";
import { APP_NAME, type DesktopApp } from "../openInApp";
import { codeBlock } from "./codeSnippet";
import { startChatForm } from "./startChat";
import { agentTypeIcon } from "./agentTypeIcon";
import { signinPanel } from "./signinPanel";
import { Laptop, Plus, SquareTerminal } from "lucide";
import { icon } from "./icons";
import { connectSessionForm, sessionNames, sessionSetup } from "./sessionMembers";
import { jobsForm } from "./jobsDialog";
import { auditForm, refreshAudit } from "./auditDialog";
import { autonomyForm } from "./autonomyDialog";
import { macOverChat } from "./macOverChat";
import { listedMacsSection } from "./listedMacs";

/** `over`: the project on screen when an agent's dialog opened, which another Mac's stays over. */
type Instructions = { kind: "instructions"; project: string; cook: string; shown: string; reset: boolean; over: string | null };
type Open = { kind: "invite" | "bots"; project: string; bead?: string; canvas?: string }
  | { kind: "mac-agents"; project: string; part: MacPart; over: string | null }
  | { kind: "session"; project: string; name: string }
  | { kind: "linear"; project: string }
  | { kind: "jobs"; project: string }
  | { kind: "audit"; project: string }
  | { kind: "my-macs"; project: string }
  | { kind: "autonomy"; project: string; cook: string; shown: string; over: string | null }
  | Instructions | null;
let open: Open = null;
/** Which part of Add agents a Mac's setup opened. */
type MacPart = "providers" | "existing";
/** The Add agent and instructions dialogs keep their element, and so what's typed, across renders. */
let botsEl: HTMLElement | null = null;
let instructionsEl: HTMLElement | null = null;
let sessionEl: HTMLElement | null = null;
let linearEl: HTMLElement | null = null;
let jobsEl: HTMLElement | null = null;
let auditEl: HTMLElement | null = null;
let myMacsEl: HTMLElement | null = null;
let autonomyEl: HTMLElement | null = null;
let invite: { open: Open; el: HTMLElement; body: HTMLElement } | null = null;
/** The control that opened the dialog, which gets focus back when it closes. */
let opener: HTMLElement | null = null;

function noteOpener() {
  opener = controlInUse();
}

/** `bead` and `canvas`: Invite people opened from that canvas of that card, so the link opens on it.
 *  `role`: the one Share starts on, in place of its usual one. */
export function openDialog(kind: "invite" | "bots", project: string, bead?: string, canvas?: string, role: RoomRole | null = null) {
  const guest = isGuestIn(project);
  if (guest && (browserGuest || !admittedOwner(project))) return;
  if (kind === "invite" && !guest) shareAs(project, role);
  noteOpener();
  open = { kind, project, bead, canvas };
  botsEl = null;
  invite = null;
  // Before the first draw, which shows Share already being set up rather than a way to start it.
  const p = selectedProject();
  if (kind === "invite" && !guest && p?.id === project) void prepareInvite(p);
  render();
}

/** The person's own project `id`, when it is on another Mac: one of their Macs, or a project already
 *  kept in the folder its setup used, which setup reuses. */
const ownOnMac = (id: string | null): Project | undefined => ownProjects().find((p) => p.id === id && isRemote(p.kitchen.host));

/** Add agents for another of the person's Macs, from its finished setup, at `part`. It shows over
 *  Settings, so the setup is still there after it. Answers why it couldn't open, or null. */
export async function openAddOnMac(project: string, part: MacPart): Promise<string | null> {
  const opened = document.activeElement;
  // Setup has only just saved it, so the window may not list it yet.
  if (!ownOnMac(project)) {
    try { state.projects = await call<Project[]>("list_projects"); } catch { /* Said below. */ }
  }
  if (!ownOnMac(project)) return "Yoke couldn't find that Mac in its list. Check it again, then try once more.";
  noteOpener();
  if (!opener && opened instanceof HTMLElement && opened !== document.body) opener = opened;
  open = { kind: "mac-agents", project, part, over: state.selected };
  botsEl = null;
  invite = null;
  render();
  document.querySelector<HTMLElement>(part === "existing" ? ".dialog .session-box input" : ".dialog .type-tile")?.focus();
  // Its agents' names, so a suggested name isn't one of theirs.
  void refreshProject(project);
  return null;
}

/** An agent's instructions: edit its own, or with `reset`, give it the default from Settings. */
export function openInstructions(project: string, cook: string, shown: string, reset: boolean) {
  noteOpener();
  open = { kind: "instructions", project, cook, shown, reset, over: state.selected };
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

/** The Macs the person lists as theirs, for someone who only joined projects: their Yoke has no
 *  Settings, where the list is otherwise. */
export function openMyMacs() {
  if (!state.selected || browserGuest) return;
  noteOpener();
  open = { kind: "my-macs", project: state.selected };
  myMacsEl = null;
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
  open = { kind: "autonomy", project, cook, shown, over: state.selected };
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
  // Not on the switch, which can't be undone: a second Enter would press it.
  document.querySelector<HTMLButtonElement>(".dialog:has(.linear-form) .dialog-x")?.focus();
}

export function closeDialog() {
  if (!open) return;
  open = linearEl = botsEl = instructionsEl = sessionEl = jobsEl = auditEl = autonomyEl = null;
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
    // A picture opened from the dialog is over it, and closes first.
    if (document.querySelector(".image-scrim")) return;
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

/** The open dialog. `inSettings` pauses it, kept as it is, unless it belongs over Settings. */
export function dialogOverlay(inSettings = false): HTMLElement | null {
  if (inSettings && open?.kind !== "mac-agents") return null;
  // Another Mac's agent's Instructions and Autonomy stay over the project they were opened over.
  const overMac = (open?.kind === "instructions" || open?.kind === "autonomy") && open.project !== state.selected && open.over === state.selected;
  const onMac = open?.kind === "mac-agents" && open.over === state.selected ? open.project : null;
  const p = open?.kind === "mac-agents" ? ownOnMac(onMac)
    : open && overMac ? macOverChat(open.project) : selectedProject();
  const guest = p && isGuestIn(p.id);
  const owner = p && !browserGuest ? admittedOwner(p.id) : null;
  // Everyone in a project may read its jobs; the form itself says who may change them. An
  // admitted Owner also invites people and adds agents, through the host's app.
  if (!open || !p || p.id !== open.project || (guest && open.kind !== "jobs" && open.kind !== "my-macs" && ((open.kind !== "invite" && open.kind !== "bots") || !owner))) {
    invite = null;
    opener = null;
    linearEl = null;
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
    return (linearEl ??= modal(`Linear for ${p.name}`, linearForm(p, () => {
      const current = state.projects.find(q => q.id === p.id);
      if (current) current.task_tracker = "beads";
      if (state.selected === p.id) stopBoard();
      resetTracker(p);
      if (open === active) closeDialog();
      showNotice(`${p.name} now uses Beads for tasks.`);
      void refreshProject(p.id);
    })));
  }
  if (open.kind === "jobs") return (jobsEl ??= modal(`Jobs in ${p.name}`, jobsForm(p)));
  if (open.kind === "my-macs") return (myMacsEl ??= modal("Macs your projects see", listedMacsSection(call, false)));
  if (open.kind === "audit") {
    if (auditEl) refreshAudit();
    return (auditEl ??= modal(`Audit log for ${p.name}`, auditForm(p, closeDialog)));
  }
  if (open.kind === "autonomy") return (autonomyEl ??= modal(`${open.shown}'s autonomy`, autonomyForm(p, open.cook, open.shown)));
  if (open.kind === "mac-agents") return (botsEl ??= modal(isRemoteAgent(p) ? `Add agents on ${p.name}` : `Add agents to ${p.name} on ${p.kitchen.host}`, addAgentForm(p, open.part)));
  if (open.kind === "session") return (sessionEl ??= modal(`Set up ${open.name}`, sessionSetup(p, open.name)));
  return (botsEl ??= modal("Add agents to Yoke", guest ? ownerAddAgentForm(p) : withoutAgents(p) ? noAgentsYet(p, closeDialog) : addAgentForm(p)));
}

/** Stop it, for the agent `agent` just started on this Mac's node for its project `id`. */
function stopNodeAgent(id: string, agent: string, name: string, say: (text: string) => void): HTMLButtonElement {
  const end = button("Stop it", async () => {
    end.disabled = true;
    try {
      say(stopOutcome(name, await call<string>(isGuestIn(id) ? "guest_own_agent_stop" : "node_agent_stop", { id, agent })));
    } catch (e) {
      say(`${name} didn't stop: ${(e as UiError).message}`);
    }
  }, "btn danger node-agent-stop");
  return end;
}

/** Add the person's own agent `name`, running on this Mac, to joined project `p`. */
async function addOwn(p: Project, name: string) {
  const offers = await call<OwnerOffer[]>("guest_offer_agent", { id: p.id, name });
  const joined = joinedIn(p.id);
  if (joined) joined.offers = offers;
  render();
}

/** The person's agents already running on this Mac, each with Add. The list stays in this window:
 *  the project hears only of one they add. */
function runningAgents(p: Project, running: Promise<string[]>): HTMLElement {
  const box = h("div", { class: "own-running" });
  const inProject = (n: string) => (joinedIn(p.id)?.offers ?? []).some((o) => o.name.toLowerCase() === n.toLowerCase() && !offerActions(o).add);
  void running.then((all) => {
    const free = all.filter((n) => !inProject(n));
    if (!free.length) return;
    box.append(
      h("p", { class: "help" }, `Or add one already running on this Mac. Only you see this list; ${p.name} sees the ones you add.`),
      h("ul", { "aria-label": "Your running agents" }, ...free.map((n) => {
        const said = h("span", { class: "note", role: "status" });
        const add = button("Add", async () => {
          add.disabled = true;
          try {
            await addOwn(p, n);
            add.remove();
            said.textContent = "Sent";
          } catch (e) {
            add.disabled = false;
            said.textContent = message(e);
          }
        }, "btn");
        add.setAttribute("aria-label", `Add ${n}`);
        return h("li", {}, h("span", { class: "name" }, n), said, add);
      })),
    );
  });
  return box;
}

/** The Claude and Codex tiles, `picked` pressed to begin with; `pick` hears each choice. */
function runtimeTiles(picked: HireBackend, pick: (runtime: HireBackend) => void): HTMLButtonElement[] {
  const tiles = AGENT_TYPES.flatMap((t) => {
    if (t.action.kind !== "hire") return [];
    const runtime = t.action.backend;
    const b = button([agentTypeIcon(t.key), h("span", { class: "label" }, t.label)], () => {
      for (const x of tiles) x.setAttribute("aria-pressed", String(x === b));
      pick(runtime);
    }, "type-tile");
    b.setAttribute("aria-pressed", String(runtime === picked));
    return [b];
  });
  return tiles;
}

/** The person's own agent, for joined project `p`: started on this Mac's node, on their own Claude
 *  or Codex login, in a folder for `p` or a project of their own, and added to `p`, where it joins unasked. */
function ownAgentForm(p: Project, running: Promise<string[]>): HTMLElement {
  const places = ownProjects().filter((x) => x.kitchen.host === "local");
  // A name offered before keeps how it stood (withdrawn, say), and every agent of this Mac's own
  // projects keeps its own, so a new agent takes another.
  const taken = new Set<string>(["sous", "Concierge", ...(joinedIn(p.id)?.offers ?? []).map((o) => o.name)]);
  for (const x of ownProjects()) {
    const st = state.status.get(x.id);
    const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
    for (const a of roster) for (const n of [a.name, agents.aliases[x.id]?.[a.name]]) if (n) taken.add(n);
    for (const n of [x.chief, x.name, slugAlias(x.name), ...sessionNames(x.id)]) if (n) taken.add(n);
  }
  const name = h("input", { name: "own-agent", value: nextCookName(taken), "aria-label": "Your agent's name", autocomplete: "off", spellcheck: "false" });
  void running.then((all) => {
    const suggested = nextCookName(taken);
    for (const n of all) taken.add(n);
    if (name.value === suggested) name.value = nextCookName(taken);
  });
  let backend: HireBackend = "claude";
  let busy = false;
  const start = h("button", { type: "submit", class: "btn primary" }, "Start on this Mac");
  const sync = () => void (start.disabled = busy || !account.ready());
  let account = accountPicker(p, backend, { changed: () => sync() });
  // Picking a kind nobody is signed in to on this Mac starts its sign-in.
  const kinds = h("ul", { class: "agent-types", "aria-label": "Kind of your agent" }, ...runtimeTiles(backend, (runtime) => {
    if (runtime === backend) return account.signInIfOut();
    backend = runtime;
    const before = account.el;
    account = accountPicker(p, backend, { changed: () => sync() });
    before.replaceWith(account.el);
    account.signInIfOut();
    sync();
  }).map((t) => h("li", {}, t)));
  // A folder for `p` comes first, never a project of their own: the one their last agent there
  // worked in, else a new one.
  const forShared = h("optgroup", { label: `For ${p.name}` }, h("option", { value: "" }, `A new folder for ${p.name}`));
  const place = h("select", { name: "own-project", "aria-label": "Works in" }, forShared);
  if (places.length) place.append(h("optgroup", { label: "Your own projects" }, ...places.map((x) => h("option", { value: x.id }, x.name))));
  const useFolder = (path: string) => {
    // A path starts with /, which no project's id does.
    if (![...forShared.children].some((o) => (o as HTMLOptionElement).value === path)) forShared.prepend(h("option", { value: path, title: path }, folderLabel(path)));
    place.value = path;
  };
  const kept = joinedIn(p.id)?.folder;
  if (kept) useFolder(kept);
  const choose = button("Choose…", async () => {
    const dir = await openFolder({ directory: true, multiple: false, defaultPath: place.value.startsWith("/") ? place.value : undefined });
    if (typeof dir === "string") useFolder(dir);
  }, "btn");
  choose.setAttribute("aria-label", "Choose a folder on this Mac");
  sync();
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (text: string, ...more: HTMLElement[]) => out.replaceChildren(h("p", { class: "notice" }, text, ...more));
  const form = h("form", { class: "hire own-agent", "aria-label": "Your own agent" }, h("p", { class: "help" }, ...withSettingsLinks(ownAgentHelp(p.name), closeDialog)), kinds, account.el, h("label", {}, h("span", {}, "Name"), name), h("label", {}, h("span", {}, "Works in"), h("span", { class: "row" }, place, choose)), h("div", { class: "actions" }, start), out);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!account.ready()) return say("Sign in first, so you can see which account your agent will use.");
    const n = name.value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) return say("A name is letters, digits, - or _, with no spaces.");
    if ([...taken].some((x) => x.toLowerCase() === n.toLowerCase())) return say(`${n} is already used or reserved here: choose another name.`);
    const own = places.find((x) => x.id === place.value);
    const picked = place.value;
    const id = account.chosen().id;
    // This Mac's own login is the one a start that names no account runs on.
    const on = id.endsWith("-default") ? {} : { account: id };
    busy = true;
    sync();
    out.replaceChildren(h("p", { class: "muted" }, `Starting ${n}…`));
    try {
      const { agent, folder } = own
        ? { agent: await call<string>("node_agent_start", { id: own.id, name: n, folder: own.folder, backend, ...on }), folder: own.folder }
        : await call<{ agent: string; folder: string }>("guest_own_agent_start", { id: p.id, name: n, folder: picked, backend, ...on });
      taken.add(n);
      name.value = nextCookName(taken);
      if (!own) {
        if (place.value === picked) useFolder(folder);
        const v = joinedIn(p.id);
        if (v) v.folder = folder;
      }
      const stop = stopNodeAgent(own?.id ?? p.id, agent, n, say);
      try {
        await addOwn(p, n);
        say(ownAgentStarted(n, own?.name ?? folder, p.name), stop);
      } catch (e) {
        say(`Started ${n} on this Mac, but it couldn't be added to ${p.name}: ${message(e)} `, stop);
      }
    } catch (e) {
      say(message(e));
    } finally {
      busy = false;
      sync();
    }
  });
  return form;
}

/** An admitted Owner's Add agents: whose Mac the agent runs on, then that choice's form. Their own Mac
 *  is chosen first and nobody approves it; one on the host's Mac is a request to the host. */
function ownerAddAgentForm(p: Project): HTMLElement {
  const running = call<[string, string][] | null>("own_agents_here").then((all) => (all ?? []).map(([n]) => n), () => []);
  const mine = h("div", {}, ownAgentForm(p, running), runningAgents(p, running));
  const ask = askForAgentForm(p);
  const choices = ([[whoseMac.mine, mine, "where-mine"], [whoseMac.theirs, ask.form, "where-host"]] as const).map(([[label, blurb], part, cls]) => {
    const tile = button([h("span", { class: "product-icon" }, icon(Laptop, 22)), h("span", { class: "label" }, callOwner(label, p.id)), h("span", { class: "blurb" }, callOwner(blurb, p.id))], () => choose(part), `where-tile ${cls}`);
    return { tile, part };
  });
  const choose = (part: HTMLElement) => {
    for (const c of choices) {
      c.part.hidden = c.part !== part;
      c.tile.setAttribute("aria-pressed", String(c.part === part));
    }
  };
  choose(mine);
  // What they already asked the host for shows whichever is chosen.
  return h("div", { class: "add-agent" }, h("div", { class: "add-where", role: "group", "aria-label": "Whose Mac it runs on" }, ...choices.map((c) => c.tile)), mine, ask.form, ask.held);
}

/** Asks the host's app for a Claude or Codex agent on the host's Mac, under the host's agent login,
 *  in the project's folder. Accounts, folders, models, sessions and Plow chats are the host's own,
 *  so they stay in the host's Add agents. `held` lists what they asked for and how it stands. */
function askForAgentForm(p: Project): { form: HTMLElement; held: HTMLElement } {
  const st = state.status.get(p.id);
  const roster = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const taken = new Set<string>(["sous", "Concierge", p.chief ?? "", ...roster.map((a) => a.name)]);
  const name = h("input", { name: "cook", value: nextCookName(taken), "aria-label": "Name", autocomplete: "off", spellcheck: "false" });
  let backend: HireBackend = "claude";
  const tiles = runtimeTiles(backend, (runtime) => {
    backend = runtime;
    name.focus();
  });
  const add = h("button", { type: "submit", class: "btn primary" }, "Send request");
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (text: string) => out.replaceChildren(h("p", { class: "notice" }, text));
  let busy = false;
  const form = h("form", { class: "hire", "aria-label": "Request an agent" }, h("label", {}, h("span", {}, "Name"), name), h("div", { class: "actions" }, add), out);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const n = name.value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) return say("A name is letters, digits, - or _, with no spaces.");
    busy = add.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, `${callOwner("Asking the owner's Yoke to add", p.id)} ${n}…`));
    try {
      const r = await call<GuestHire>("guest_hire", { id: p.id, name: n, backend });
      taken.add(r.name);
      name.value = nextCookName(taken);
      say(callOwner(guestHireText(r), p.id));
      // The request the host keeps is listed below at once, not only at the room's next change.
      if (r.state !== "added") {
        const v = await call<GuestView | null>("guest_view", { id: p.id }).catch(() => null);
        const room = joinedIn(p.id);
        if (v && room) room.hires = v.hires;
      }
      drawHeld();
    } catch (err) {
      say(message(err));
    } finally {
      busy = add.disabled = false;
    }
  });
  // The new agents the host kept until they start, kept current while the dialog is open: the
  // host may answer at any time.
  const held = h("ul", { class: "held-agents", "aria-label": callOwner("Waiting for the owner", p.id) });
  const drawHeld = () => {
    const hires = joinedIn(p.id)?.hires ?? [];
    held.replaceChildren(...hires.map((x) => {
      const gone = () => {
        const room = joinedIn(p.id);
        if (room) room.hires = (room.hires ?? []).filter((y) => y.id !== x.id);
        drawHeld();
      };
      const waits = x.state === "waiting" || x.state === "starting" || x.state === "room";
      return h(
        "li",
        {},
        callOwner(heldHireText(x), p.id),
        " ",
        waits
          ? button("Cancel", () => void call("chat_cancel", { id: p.id, message: x.id }).then(gone, (err) => say(message(err))), "link held-agent-cancel")
          : button("Dismiss", () => void call("guest_dismiss", { id: p.id, msg: x.id }).then(gone), "link held-agent-dismiss"),
      );
    }));
  };
  drawHeld();
  // Stops once the dialog that was on screen has closed.
  let shown = false;
  const redraw = setInterval(() => {
    if (held.isConnected) shown = true;
    else if (shown) return clearInterval(redraw);
    drawHeld();
  }, 1000);
  return {
    form: h(
      "div",
      { class: "ask-host" },
      h("p", { class: "help" }, callOwner(whoseMac.request, p.id)),
      h("ul", { class: "agent-types", "aria-label": "Kinds of agent" }, ...tiles.map((t) => h("li", {}, t))),
      form,
    ),
    held,
  };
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

/** Add agent, in two parts: Connect AI providers, a tile per kind of agent (Claude and Codex start a cook
 *  here, Plow agent starts a chat), and Connect existing agents, a session you run or a Plow chat.
 *  `onMac`: only what acts on the other Mac `p` is, with that part ready. Plow's chats, and agents
 *  that run in an app of their own, are this Mac's. */
function addAgentForm(p: Project, onMac?: MacPart): HTMLElement {
  const chats = h("details", { class: "plow-chats" }, h("summary", {}, "Plow chats"));
  // Plow's chat list loads only for someone who opens it.
  const showChats = () => chats.open && !chats.querySelector(".bots") && chats.append(botsForm());
  chats.addEventListener("toggle", showChats);
  const hireBox = h("div", { class: "hire-box" });
  const sessionBox = h("div", { class: "hire-box session-box" });
  const tiles: HTMLButtonElement[] = [];
  const reserved = new Set<string>();
  let addClaudeAccount: (() => void) | null = null;
  let currentHire: ReturnType<typeof hireForm> | null = null;
  const choose = (t: AgentType, tile: HTMLButtonElement) => {
    // Again on the chosen tile: keep what's typed in its form.
    if (t.action.kind === "hire" && tile.getAttribute("aria-pressed") === "true") return;
    for (const x of tiles) x.setAttribute("aria-pressed", String(x === tile));
    sessionBox.replaceChildren();
    if (t.action.kind === "hire") {
      currentHire = hireForm(p, t.label, t.action.backend, reserved, !onMac);
      hireBox.replaceChildren(currentHire.el);
      hireBox.querySelector("input")?.focus();
    } else if (t.action.kind === "plow") {
      // A chat started here is added to the list under Plow chats: draw that list again.
      const fresh = () => chats.querySelector(".bots")?.replaceWith(botsForm());
      hireBox.replaceChildren(startChatForm(fresh));
      chats.open = true;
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
  const kinds = AGENT_TYPES.filter((t) => !onMac || t.action.kind === "hire").map(tile);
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
      hireBox.replaceChildren();
      sessionBox.replaceChildren(connectSessionForm(p, !!onMac));
      sessionBox.querySelector("input")?.focus();
    },
    "type-tile type-session",
  );
  session.setAttribute("aria-description", "Connect a session you run yourself");
  tiles.push(session);
  const list = h(
    "div",
    { class: "add-agent" },
    h(
      "section",
      { class: "add-providers", "aria-label": "Connect AI providers" },
      h("h3", {}, "Connect AI providers"),
      h("ul", { class: "agent-types", "aria-label": "AI providers" }, ...kinds),
      hireBox,
    ),
    h(
      "section",
      { class: "add-existing", "aria-label": "Connect existing agents" },
      h("h3", {}, "Connect existing agents"),
      h("ul", { class: "agent-types", "aria-label": "Existing agents" }, h("li", {}, session)),
      sessionBox,
      onMac ? null : chats,
    ),
  );
  if (onMac === "existing") session.click();
  // A project on another Mac adds its agents there, so there's no Mac to choose.
  return p.kitchen.host === "local" ? whereAgentsRun(list) : list;
}

/** Add agents' first screen: agents on this Mac (the list), or set up another Mac for them. */
function whereAgentsRun(list: HTMLElement): HTMLElement {
  list.hidden = true;
  const here = button(
    [h("span", { class: "product-icon" }, icon(Laptop, 22)), h("span", { class: "label" }, "On this Mac"), h("span", { class: "blurb" }, "Agents that run here")],
    () => {
      where.hidden = true;
      list.hidden = false;
      list.querySelector<HTMLElement>(".type-tile")?.focus();
    },
    "where-tile where-here",
  );
  const worker = button(
    [h("span", { class: "label" }, "+ Add another Mac"), h("span", { class: "blurb" }, "Set up another Mac to run agents")],
    () => {
      closeDialog();
      setMode({ kind: "settings" });
      focusSettingsSection(OTHER_MACS);
      openMacSetup();
    },
    "where-tile where-worker",
  );
  const where = h("div", { class: "add-where", role: "group", "aria-label": "Where agents run" }, here, worker);
  return h("div", { class: "add-agents" }, where, list);
}

/** Name and folder for a new cook, then `agent_hire`: what it came to shows below. */
function hireForm(p: Project, label: string, backend: HireBackend, reserved: Set<string>, ownApp = true): { el: HTMLElement; startSignin: () => void } {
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
  const account = p.kitchen.host === "local" ? accountPicker(p, backend) : null;
  const model = modelPicker(p, backend);
  // A Claude agent in a project on this Mac can run under this Mac's own node.
  const onNode = backend === "claude" && p.kitchen.host === "local" ? h("input", { type: "checkbox", name: "node" }) : null;
  // The node runs agents on this Mac's own Claude login, so no other account is offered with it.
  onNode?.addEventListener("change", () => {
    if (account) account.el.hidden = onNode.checked;
  });
  const form = h(
    "form",
    { class: "hire", "aria-label": `New ${label} agent` },
    h("label", {}, h("span", {}, "Name"), name),
    h("label", {}, h("span", {}, "Working folder"), h("span", { class: "row" }, folder, pick)),
    account?.el ?? null,
    model.el,
    onNode ? h("label", { class: "hire-node" }, onNode, h("span", {}, "Run it on this Mac's Yoke node")) : null,
    h("div", { class: "actions" }, add),
    out,
  );
  if (backend === "codex" && ownApp) form.append(openAppRow("codex", "Or use Codex in its own app:", "Open the Codex app"));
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
      const chosen = model.chosen();
      if (onNode?.checked) {
        const agent = await call<string>("node_agent_start", { id: p.id, name: n, folder: folder.value.trim(), ...chosen });
        taken.add(n);
        name.value = nextCookName(taken);
        const end = stopNodeAgent(p.id, agent, n, say);
        say(`Started ${n} on this Mac's node with the default instructions, on this Mac's own Claude login. It shows under Agents, on this Mac's node. `, end);
        return;
      }
      const on = account?.chosen() ?? null;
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

/** Add agent's "Account" row: which subscription the new cook runs on, and an in-app sign-in
 * to add one. Nothing is chosen for the person: the picker starts on the account with the most
 * headroom, and Add confirms it. `own`: for the person's own agent on this Mac's node, which runs on
 * any saved account but not on a login that is signed out; `changed` hears when `ready` may have. */
function accountPicker(p: Project, backend: HireBackend, own?: { changed: () => void }): { el: HTMLElement; start: () => void; chosen: () => { id: string; text: string }; ready: () => boolean; signInIfOut: () => void } {
  const select = h("select", { name: "account", "aria-label": "Account" });
  const nowSec = () => Math.floor(Date.now() / 1000);
  // A pick the person made stays picked when the list refreshes.
  let touched = false;
  select.addEventListener("change", () => {
    touched = true;
    told();
  });
  let codex: CodexAccounts | undefined;
  const vendor = backend === "claude" ? "Claude" : "ChatGPT";
  const nobody = h("p", { class: "help" });
  let loaded = false;
  /** Why the accounts couldn't be read, or null. */
  let unread: string | null = null;
  const out = () => loaded && !!own && unread === null && (select.options[select.selectedIndex]?.disabled ?? true);
  /** Say whether the account shown can be used. */
  const told = () => {
    nobody.hidden = !own || (unread === null && !out());
    nobody.textContent = unread === null ? `You aren't signed in to ${vendor} on this Mac. Sign in, then start your agent.` : `Couldn't read the accounts on this Mac, so your agent can't start. Close Add agents and open it again to retry. What went wrong: ${unread}`;
    signIn.textContent = out() ? `Sign in to ${vendor}…` : `Sign in to another ${vendor} account…`;
    if (loaded) own?.changed();
  };
  const show = (accounts: PickableAccount[], pick?: string) => {
    const keep = touched ? select.value : undefined;
    const choices = accountChoices(accounts, backend, nowSec(), codex, !!own);
    select.replaceChildren(
      ...choices.map((c) => {
        const o = h("option", { value: c.id }, c.disabled ? `${c.text} (${c.disabled})` : c.text);
        o.disabled = c.disabled !== null;
        return o;
      }),
    );
    const usable = (id?: string) => id !== undefined && choices.some((c) => c.id === id && !c.disabled);
    // The account just signed in to, even one that can't be used: never another in its place.
    select.value = usable(pick) || (own && pick) ? pick! : usable(keep) ? keep! : preselect(choices, accounts, nowSec(), busyOnThisMac());
    told();
  };
  let fills = 0;
  const fill = async (pick?: string) => {
    const mine = ++fills;
    let accounts: PickableAccount[] = [];
    // Until the list is read again, what it shows isn't the account just signed in to.
    if (loaded) {
      loaded = false;
      own?.changed();
    }
    let failed: string | null = null;
    // A swarm that can't be asked is taken as one that can't run them.
    const asked = backend === "codex" && !own ? call<CodexAccounts | null>("codex_accounts", { id: p.id }).catch(() => null) : null;
    try {
      const listed = await call<PickableAccount[] | null>("accounts_list");
      if (Array.isArray(listed)) accounts = listed;
    } catch (e) {
      // A swarm's agent can still run on this Mac's own login. The person's own waits for its name.
      failed = message(e);
    }
    const can = own ? { supported: true, sign_in_again: [] } : (await asked) ?? undefined;
    // A newer read, of the account signed in to meanwhile, says it instead.
    if (mine !== fills) return;
    unread = failed;
    codex = can;
    loaded = true;
    show(accounts, pick);
  };

  const signin = signinPanel({
    call,
    backend,
    text: (s) => (own ? ownSigninText(s) : signinText(s, codex?.supported)),
    onActive: (on) => {
      signIn.disabled = on;
      own?.changed();
    },
    onSaved: (s) => void fill(s.account.id),
  });
  const signIn = button("", () => signin.begin(), "btn");
  const panel = signin.el;
  // This Mac's login until the saved accounts load.
  show([]);
  const filled = fill();

  const el = h("div", { class: "account-pick" }, h("label", {}, h("span", {}, own ? "Account on this Mac" : "Account"), select), nobody, h("div", { class: "row" }, signIn), panel);
  const begin = () => { if (!signin.active()) signin.begin(); };
  return {
    el,
    start: begin,
    ready: () => loaded && unread === null && !out() && !signin.active(),
    // Once the accounts have loaded, unless another kind was picked meanwhile.
    signInIfOut: () => void filled.then(() => { if (out() && el.isConnected) begin(); }),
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
  /** The field for `renaming`, the same one through every redraw so it keeps what is typed. */
  let field: HTMLElement | null = null;
  let saving = false;
  let note = "";
  /** The "Other chats" section is open, and the chat with people awaiting a yes. */
  let othersOpen = false;
  let confirming = "";

  const chatOf = (uid: string) => (listed?.state === "ready" ? listed.chats.find((c) => c.uid === uid) : undefined);
  const addedRow = ([alias, uid]: [string, string]) => {
    const label = renaming === alias ? (field ??= renameField(alias)) : button(`@${alias}`, () => ((renaming = alias), (field = null), draw()), "alias");
    if (renaming !== alias) label.title = "Rename";
    const c = chatOf(uid);
    const reach = c?.kind === "people" ? h("span", { class: "reaches" }, `Reaches ${andList(c.people)}`) : "";
    return h("li", {}, label, h("span", { class: "chat-name" }, c?.name ?? "", reach), button("Remove", () => remove(alias, uid), "danger"));
  };
  const remove = (alias: string, uid: string) => {
    // A row held on screen during a press can name an agent that was just renamed or removed.
    if (bots?.aliases[alias] !== uid) return;
    void save(() => call("remove_bot_alias", { alias }), `Removed @${alias}.`);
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
    onLeave(focusKeyed(input, `rename-agent:${alias}`), () => input.isConnected && commit());
    queueMicrotask(() => input.isConnected && (input.focus(), input.select()));
    return input;
  };
  const add = (c: PlowChat) => {
    // A row held on screen during a press can offer a chat that was just added.
    if (!bots || saving || Object.values(bots.aliases).includes(c.uid)) return;
    confirming = "";
    const alias = aliasFor(c, Object.keys(bots.aliases));
    void save(() => call("set_bot_alias", { alias, chat: c.uid }), `Added @${alias}, listed under Added. Type @${alias} in any chat to message it, or click its name to rename it.`);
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
    // A press is kept at once, so a redraw before the toggle event lands doesn't undo it.
    d.querySelector("summary")?.addEventListener("click", () => (othersOpen = !d.open));
    d.addEventListener("toggle", () => (othersOpen = d.open));
    return d;
  };

  const draw = () => {
    // A click in progress would be lost to a redraw: it runs right after the click instead. The
    // first draw has nothing on screen to lose.
    if (box.hasChildNodes() && holdForPress(draw, box)) return;
    const added = Object.entries(bots?.aliases ?? {});
    const byChat = new Map(added.map(([a, c]) => [c, a]));
    const problem = listed && listProblem(listed);
    const ready = listed?.state === "ready" ? listed.chats : [];
    keepingFocus(() => box.replaceChildren(
      h("p", { class: "help" }, "Pick a Plow chat that has an agent in it. You can then talk to it in any chat by typing @name."),
      !listed
        ? h("p", { class: "muted" }, "Looking for your Plow chats…")
        : problem
          ? h("div", { role: "status" }, h("p", { class: "notice" }, problem.text, " ", button("Try again", () => void list(), "link")), problem.command ? codeBlock(problem.command) : "")
          : h("ul", { class: "chat-picks", "aria-label": "Agents in your Plow chats" }, ...ready.filter((c) => c.kind === "agent").map((c) => pick(c, byChat.get(c.uid)))),
      listed ? others(ready.filter((c) => c.kind !== "agent"), byChat) : "",
      added.length ? h("h3", {}, "Added") : "",
      added.length ? h("ul", { class: "aliases" }, ...added.map(addedRow)) : "",
      // Said beside Added, where a chat just added now is.
      note ? h("p", { class: "notice", role: "status" }, note) : "",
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
    ));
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
