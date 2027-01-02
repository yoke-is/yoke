// App state and the actions that change it. Components read `state` and call
// actions; every action ends by asking for a render.

import { forgetCardDrafts } from "./cardDrafts";
import { holdForPress, pressInProgress } from "./pressHold";
import { invoke } from "@tauri-apps/api/core";
import { called } from "./called";
import { rememberRemote } from "./remoteStatus";
import { forgetProjectDrafts } from "./settingsDrafts";
import type { View } from "./context";
import { ensureBeadIds, loadThreads } from "./chat";
import { Arrival, SAVED_MS, SOON, SOON_BATCH } from "./renderSoon";
import { noteLatest } from "./components/team";
import { toast } from "./components/toast";
import { callOwner, isGuestIn, pendingJoin } from "./role";
import { kitchenWorded } from "./kitchenWords";
import { logLeftOut, plainWords, toUiError, type KitchenStatus, type Project, type UiError } from "./logic";
import { closeThreadList, openThread } from "./threadOpen";

export interface KitchenInfo {
  id: string;
  name: string;
  cwd: string | null;
  running: boolean;
}

export type Mode =
  | { kind: "view" }
  | { kind: "add"; withoutAgents?: true }
  | { kind: "rename"; id: string }
  | { kind: "settings" }
  | { kind: "inbox" }
  /** People, or one person's page there when `person` names their key (`personKey`), or that
   *  person's inbox when `inbox` is set too. */
  | { kind: "people"; person?: string; inbox?: true };

/** A guest's joined room, as the backend reports it. */
export interface Pending {
  id: string;
  text: string;
  context?: string;
  /** The Owner's own agent it is for, in place of the project's. */
  agent?: { member: string; name: string };
  /** The channel it is sent in; none for General. */
  channel?: string;
  at: number;
  ack: { status: "sent" | "waiting" | "held" | "refused" | "failed"; message?: string; error?: string } | null;
}
export interface GuestView {
  registry?: import("./registryLogic").Registry | null;
  room: string;
  member: string;
  name: string;
  connected: boolean;
  host_online: boolean;
  admitted: boolean;
  /** What the host let this guest do; a Viewer can't type or act. */
  access?: "owner" | "lead" | "collaborator" | "viewer";
  removed: boolean;
  /** The relay said the host removed this guest (a sign-in to another account is only `removed`). */
  revoked?: boolean;
  /** The host deleted the room: it is gone for everyone. */
  deleted?: boolean;
  /** The guest is no longer in the host's organization. */
  left_org?: boolean;
  /** Signed in as another Yoke account than the one that joined: the relay won't let it in. */
  other_account?: boolean;
  /** The relay isn't letting in the account that joined, and didn't say the host removed it. */
  not_let_in?: boolean;
  problem: string | null;
  /** The project is on the server, so nothing waits on a host's Mac: where each request to an agent
   *  is, who is in it, whether this person made the project, and the server's address (`at`). Only
   *  the web app opens one so far. */
  server?: { requests: Record<string, { state: string; reason?: string }>; mine: boolean; people: import("./serverProjectLogic").ServerPerson[]; at?: string; leases?: Record<string, import("./serverProjectLogic").TaskLease> };
  /** Beads the host's snapshot left out to fit. */
  omitted_beads: number;
  /** How many of those were open; an older Yoke doesn't say. */
  omitted_open_beads?: number;
  outbox: Pending[];
  /** The host's own name, and where their photo is when they have one; none from an older Yoke. */
  host?: { name: string; photo?: string | null } | null;
  /** Who else is in the project by name, as the host sent them with the tasks: the host too while
   *  `host` is missing. Only the web app gives it. */
  people?: string[];
  /** The host's member id once the relay has named it: whom a direct message to the host goes to. */
  host_id?: string | null;
  /** The channels this person can read, where each message is, and the names of the people the
   *  channels are for; none until the host shares them, as an older Yoke never does. */
  channels?: (import("./channelsLogic").ChannelsView & { names: Record<string, string> }) | null;
  /** This Owner's new agents the host kept for their Approve, and how each went; none from an older Yoke. */
  hires?: import("./addAgent").HeldHire[];
  /** The rooms this project moved here from while this Mac was already in this one. */
  moved_from?: string[];
  /** This Mac's own agents offered to the project, and how each stands; none from an older Yoke. */
  offers?: import("./ownerAgentsLogic").OwnerOffer[];
  /** The folder on this Mac where this person's own agents last worked for the project. */
  folder?: string | null;
  /** Messages to this person's own agents that wait for their Approve or are under way; none from an older Yoke. */
  agent_asks?: import("./ownerAgentsLogic").AgentAsk[];
}

export const state = {
  /** What this copy of Yoke is: it hosts projects, only joined some, or hasn't chosen yet. A host
   *  may have joined some too; what it is in a project is `roleIn` in role.ts. */
  role: "host" as "host" | "guest" | "fresh",
  /** The rooms this Mac joined, first joined first; the web app opens one at a time. Read one by its
   *  project with `joinedIn` in role.ts. */
  joined: [] as GuestView[],
  /** Host setup's checklist is on screen: after choosing to host, until a folder is opened or it is skipped. */
  setup: false,
  /** The room relay answered its last check; until then, Invite and Join stay hidden. */
  relayUp: false,
  projects: [] as Project[],
  /** False until the first project list (or its error) arrives. */
  loaded: false,
  preparingSwarms: false,
  swarmFailures: new Set<string>(),
  selected: null as string | null,
  view: (["board", "library", "memory", "deploy", "shipped", "catchup"].includes(localStorage.getItem("yoke.view") ?? "") ? localStorage.getItem("yoke.view") : "chat") as View,
  mode: { kind: "view" } as Mode,
  loadError: null as UiError | null,
  notice: null as string | null,
  status: new Map<string, KitchenStatus | UiError | "loading">(),
  /** When the read behind each project's `status` began, so a line can tell a read from before a send. */
  statusReadAt: new Map<string, number>(),
  beads: new Map<string, boolean | UiError>(),
};

type Draw = (arrived?: ReadonlySet<string>) => void;
let renderFn: Draw = () => {};
/** `fn` draws the window; given `arrived`, all that changed since its last draw is what came to
 *  those projects' threads. */
export function onRender(fn: Draw) {
  renderFn = fn;
  whole = true;
}
/** Something other than an arrival asked for the next draw, so it can't be told what changed. */
let whole = true;
const arrived = new Set<string>();
let soonFrame = 0;
let soonTimer: ReturnType<typeof setTimeout> | 0 = 0;
let drewAt = -Infinity;
/** How long the last redraw took. */
let drewFor = 0;

/** With SOON or an Arrival, waits for the next frame and, after a recent redraw, for the rest of SOON_BATCH,
 *  or for a line just saved only for the rest of the shorter SAVED_MS (see renderSoon.ts); any render() before then does the redraw, and the waiting one is dropped. */
export function render(when?: unknown) {
  // Dev only, for dev/benchThread.mjs --why: who asked for this render. Not in production builds.
  if (import.meta.env.DEV) (globalThis as { __renderWhy?: (soon: boolean) => void }).__renderWhy?.(when === SOON || when instanceof Arrival);
  if (when instanceof Arrival) arrived.add(when.project);
  else whole = true;
  // A hidden window has no frames. What arrives there is drawn without one, so that on the way back it
  // isn't all new, and read aloud (readAloudSwitch.ts).
  const saved = when instanceof Arrival && when.saved;
  if (when === SOON || (when instanceof Arrival && (saved || !document.hidden))) {
    if (when !== SOON) document.addEventListener("visibilitychange", drawBeforeHidden);
    // A saved line needs no frame, so it doesn't wait for one either: a hidden window has none.
    if (!saved && (soonFrame || soonTimer)) return;
    if (soonTimer) clearTimeout(soonTimer);
    soonTimer = 0;
    const nextFrame = () => {
      soonFrame = requestAnimationFrame(() => {
        soonFrame = 0;
        draw();
      });
    };
    const apart = saved ? Math.min(SOON_BATCH.ms, Math.max(SAVED_MS, drewFor * 2)) : SOON_BATCH.ms;
    const wait = drewAt + apart - performance.now();
    // Most of the 0.1 s goes to the chat's own wait for the reader's scroll (scrollStill.ts), so a
    // saved line doesn't also wait for a frame: `apart` already keeps a run of them from each drawing.
    const go = saved ? draw : nextFrame;
    if (wait > 0) soonTimer = setTimeout(() => {
      soonTimer = 0;
      go();
    }, wait);
    else go();
    return;
  }
  draw();
}

/** What arrived and still waits for a frame is drawn as the window is hidden, for the same reason. */
function drawBeforeHidden() {
  if (document.hidden && arrived.size) draw();
}

/** Clears what waits and stamps the time before drawing, so a draw that throws still counts
 *  as one and no read stays stuck waiting. */
function draw() {
  if (soonFrame) cancelAnimationFrame(soonFrame);
  if (soonTimer) clearTimeout(soonTimer);
  soonFrame = 0;
  soonTimer = 0;
  // A click in progress would be lost to a redraw: it runs right after the click instead.
  if (holdForPress(draw)) return;
  // Dev only, for dev/pressRedraw.check.mjs: each redraw that actually draws.
  if (import.meta.env.DEV) (globalThis as { __drew?: () => void }).__drew?.();
  drewAt = performance.now();
  const only = whole ? undefined : new Set(arrived);
  whole = false;
  arrived.clear();
  try {
    renderFn(only);
  } catch (e) {
    // What this draw left undone is unknown.
    whole = true;
    throw e;
  } finally {
    drewFor = performance.now() - drewAt;
  }
}

export function selectedProject(): Project | undefined {
  return state.projects.find((p) => p.id === state.selected);
}

const readySwarms = new Map<string, string>();
const swarmKey = (p: Project) => JSON.stringify([p.folder, p.kitchen.host, p.kitchen.name]);
const swarmReady = (id: string) => { const p = state.projects.find(p => p.id === id); return p && readySwarms.get(id) === swarmKey(p); };
/** Whether project `id`'s swarm is still being prepared, so `call` refuses to read it. */
export const swarmPreparing = (id: string) => !isGuestIn(id) && state.preparingSwarms && !swarmReady(id);

/** The last check of this Mac's swarms ran to its end: a project it didn't block may be read, though it isn't ready. */
let swarmsChecked = false;
/** Whether project `id` of this Mac's own may be read: its swarm is ready, or was checked and not
 *  blocked. Before that check `call` can let one read through and refuse the next; it does so too
 *  when the projects are loaded again while one that isn't ready is being read. */
export const projectReadable = (id: string) => !state.swarmFailures.has(id) && (swarmsChecked || !!swarmReady(id));
const readableWaiters = new Set<(id: string) => void>();
const readableTold = new Set<string>();
/** Call `f` with each of this Mac's own projects once it is readable, and again when it is after a
 *  time when it wasn't; those that already are, at once. */
export function onProjectReadable(f: (id: string) => void) {
  for (const id of readableTold) f(id);
  readableWaiters.add(f);
}
function tellReadable() {
  for (const { id } of state.projects) {
    if (isGuestIn(id)) continue;
    if (!projectReadable(id)) readableTold.delete(id);
    else if (!readableTold.has(id)) {
      readableTold.add(id);
      for (const f of readableWaiters) f(id);
    }
  }
}

// A view that reads on its first draw treats a "preparing" refusal as not read yet: refusedWhilePreparing (logic.ts).
export async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const projectId = args.id === undefined ? undefined : state.projects.find(p => p.id === args.id)?.id;
  const safe = cmd.startsWith("stop") || cmd.startsWith("resume") || cmd.startsWith("dm_") || ["rename_project", "remove_project", "set_chief", "chat_history", "last_project_action", "item_share_get", "item_share_members_apart", "item_share_revoke", "message_timing_read"].includes(cmd) || (cmd === "room_act" && args.act === "close");
  if (projectId && !isGuestIn(projectId) && !safe && (state.swarmFailures.has(projectId) || swarmPreparing(projectId))) {
    if (state.swarmFailures.has(projectId)) throw {kind:"swarm_unresolved",message:"This project's swarm could not be verified. Check its Mac and folder, then edit and save the project to retry."} satisfies UiError;
    throw {kind:"preparing",message:"This project's swarm is being prepared. Try again shortly."} satisfies UiError;
  }
  try {
    const result = await invoke<T>(cmd, args);
    called(cmd, result);
    return result;
  } catch (e) {
    const error = kitchenWorded(toUiError(e));
    if (error.details) logLeftOut(invoke, error.kind, error.details);
    // Joining and opening are about a project other than the one on screen.
    const room = cmd === "guest_join" || cmd === "guest_open" ? null : args.id ?? (cmd.startsWith("guest_") && state.joined?.length === 1 ? state.joined[0].room : null);
    throw typeof room === "string" ? { ...error, message: callOwner(error.message, room) } : error;
  }
}

/** Whether the Inbox is on screen: its own page, or your inbox under People (Yoke › People › you › Inbox).
 *  Someone else's inbox there is their side panel's sections, not the Inbox. */
export function inboxShown(): boolean {
  if (state.mode.kind === "inbox") return true;
  return state.mode.kind === "people" && !!state.mode.inbox && state.mode.person === "you" && state.role !== "guest" && !isGuestIn(state.selected);
}

export function setMode(mode: Mode) {
  state.mode = mode;
  if (mode.kind !== "view") state.notice = null;
  render();
}

export function setView(view: View) {
  // Leaving Chat or Board saves it too: a launch restored onto one never went through here.
  const build = [view, state.view].find((v) => v === "chat" || v === "board");
  if (build) localStorage.setItem("yoke.build", build);
  // Asking for the chat shows its channel; a thread opened from the list keeps the list behind it.
  if (view === "chat" && !(state.selected && openThread(state.selected))) closeThreadList();
  state.view = view;
  localStorage.setItem("yoke.view", view);
  render();
}

/** Where Build returns to: the last of Chat and Board shown, kept across launches. */
export function lastBuildView(): "chat" | "board" {
  return globalThis.localStorage?.getItem("yoke.build") === "board" ? "board" : "chat";
}

/** Whether something lies over the notice drawn in `main`: another pane in a narrow window, or a
 *  thread, a task, a live view or another right-hand panel in a wide one, which can be dragged wide enough to reach it.
 *  A task's own panel spans the view and lets presses through: its drawer is what covers. */
function covered(main: HTMLElement, line: Element): boolean {
  const { right } = line.getBoundingClientRect();
  return main.inert || [...document.querySelectorAll(".window > :is(.side-panel, .live-view), .window > .task-panel :is(.drawer, .canvas-panel)")].some((over) => over.getBoundingClientRect().left < right);
}

/** Say `msg` where the chat and the Board show it, and in a toast when that is covered. `lines`: task
 *  news, one task to a line, which a toast says on the pages with no such place too. Screen readers
 *  aren't given the toast when they read the words from the chat's own status, covered or not. */
export function showNotice(msg: string, lines = false) {
  state.notice = msg;
  render();
  // A press in progress holds that redraw, and what covers the line shows only once it's drawn. Task
  // news doesn't wait: a notice after it would take its place, unseen, and a guest finds it nowhere else.
  // Said then, it may be read out again from the chat's status once that is drawn.
  if (lines && pressInProgress()) return toast(msg, { lines, plain: true });
  const tell = () => state.notice === msg && toastUnseen(msg, lines);
  if (!holdForPress(tell, "notice")) tell();
}

function toastUnseen(msg: string, lines: boolean) {
  const main = document.querySelector("main");
  const line = main?.querySelector(":scope > .notice");
  const heard = !main?.inert && !!line?.querySelector('[role="status"]');
  if (main && line ? covered(main, line) : lines) toast(msg, { silent: heard, lines, plain: lines });
}

interface SwarmReport { projects: Project[]; ready: Project[]; failed: string[]; blocked: string[]; message: string | null }
let swarmNotice: string | null = null;
let projectLoad = 0;
/** Keeps the selection on a listed project. A join still finishing isn't listed yet: the window
 *  waits on that one, unless the person has picked another project meanwhile. */
function selectListed() {
  if (state.projects.some((p) => p.id === state.selected)) return;
  state.selected = pendingJoin()?.room ?? state.projects[0]?.id ?? null;
}
export async function loadProjects() {
  const generation = ++projectLoad;
  let stopped = false;
  try {
    let projects = await call<Project[]>("list_projects");
    if (generation !== projectLoad) return;
    state.projects = projects;
    state.loaded = true;
    selectListed();
    // A project this Mac joined has its swarm on the host's Mac: nothing here to check, and the
    // reports below list only this Mac's own.
    const joined = projects.filter((p) => isGuestIn(p.id));
    const own = projects.filter((p) => !isGuestIn(p.id));
    void loadThreads(joined, true);
    if (own.some(p => readySwarms.get(p.id) !== swarmKey(p))) {
      state.preparingSwarms = true;
      swarmsChecked = false;
      tellReadable();
      for (const p of own) if (!swarmReady(p.id)) { state.status.delete(p.id); state.beads.delete(p.id); }
      render();
      // One check per Mac, side by side: a Mac slow to answer over SSH holds up only its own projects.
      const messages = new Map<string, string>();
      const check = async (host: string) => {
        const result = await call<Project[] | SwarmReport>("ensure_project_swarms", { host });
        if (generation !== projectLoad) return;
        const here = (list: Project[]) => list.filter((p) => p.kitchen.host === host);
        if (Array.isArray(result)) {
          projects = [...result, ...joined];
          for (const p of here(result)) { state.swarmFailures.delete(p.id); readySwarms.set(p.id, swarmKey(p)); }
        } else if (result) {
          projects = [...result.projects, ...joined];
          for (const p of here(result.projects)) state.swarmFailures.delete(p.id);
          for (const p of here(result.ready)) readySwarms.set(p.id, swarmKey(p));
          for (const id of result.blocked) { state.swarmFailures.add(id); readySwarms.delete(id); state.status.set(id, {kind:"swarm_unresolved",message:"This project's swarm could not be verified. Check its Mac and folder, then edit and save the project to retry."}); }
          if (result.message) messages.set(host, result.message); else messages.delete(host);
          const message = [...messages.values()].join(" ") || null;
          if (message) { swarmNotice = message; state.notice = message; }
          else { if (state.notice === swarmNotice) state.notice = null; swarmNotice = null; }
        }
        state.projects = projects;
        render();
        tellReadable();
        // Not before its Mac's check: until then its channels and replies are refused too (`call`).
        void loadThreads(here(projects).filter((p) => swarmReady(p.id)), true);
        if (state.selected && here(projects).some((p) => p.id === state.selected) && swarmReady(state.selected)) refreshProject(state.selected);
      };
      const hosts = [...new Set(own.map((p) => p.kitchen.host))];
      const checks = await Promise.allSettled(hosts.map(check));
      stopped = checks.some((c) => c.status === "rejected" && (c.reason as UiError).kind === "stopped");
      const failure = checks.find((c): c is PromiseRejectedResult => c.status === "rejected");
      if (failure) {
        projects = await call<Project[]>("list_projects");
        if (generation === projectLoad && (failure.reason as UiError).kind !== "stopped") state.notice = (failure.reason as UiError).message;
      }
    }
    if (generation !== projectLoad) return;
    state.projects = projects;
    state.loadError = null;
    selectListed();
  } catch (e) {
    state.loadError = e as UiError;
  }
  if (generation !== projectLoad) return;
  state.preparingSwarms = false;
  // Refused while everything is stopped, it checked nothing: Resume loads the projects again.
  swarmsChecked = !stopped;
  state.loaded = true;
  render();
  tellReadable();
  void loadThreads(state.projects);
  if (state.selected) refreshProject(state.selected);
}

// Latest refresh per project; an older one that finishes late is dropped.
const refreshSeq = new Map<string, number>();

/** Store a status read begun now unless a refresh started since has the newer one. */
export function statusWriter(id: string) {
  const seq = refreshSeq.get(id) ?? 0;
  const began = Date.now();
  return (st: KitchenStatus | UiError) => {
    if ((refreshSeq.get(id) ?? 0) === seq) {
      state.status.set(id, st);
      state.statusReadAt.set(id, began);
      const p = state.projects.find((p) => p.id === id);
      if (p && "agents" in st) rememberRemote(p);
    }
  };
}

/** Read a project's status again. `draw` is false for a caller that redraws right after. */
export async function refreshProject(id: string, draw = true) {
  if (!isGuestIn(id) && (state.swarmFailures.has(id) || swarmPreparing(id))) return;
  // One the web app can only name has nothing to read here.
  if (state.projects.find((p) => p.id === id)?.on_mac) return;
  const seq = (refreshSeq.get(id) ?? 0) + 1;
  refreshSeq.set(id, seq);
  const began = Date.now();
  if (!state.status.has(id)) state.status.set(id, "loading");
  if (draw) render();
  const [st, beads] = await Promise.allSettled([
    call<KitchenStatus | UiError>("kitchen_status", { id }),
    call<boolean>("has_beads", { id }),
  ]);
  if (refreshSeq.get(id) !== seq) return;
  state.status.set(id, st.status === "fulfilled" ? st.value : (st.reason as UiError));
  state.statusReadAt.set(id, began);
  const p = state.projects.find((p) => p.id === id);
  if (p && st.status === "fulfilled") rememberRemote(p);
  state.beads.set(id, beads.status === "fulfilled" ? beads.value : (beads.reason as UiError));
  // Refresh can discover metadata, but must never provision swarms or run host work for guests.
  // A load begun meanwhile has the newer list.
  const load = projectLoad;
  try {
    const projects = await call<Project[]>("list_projects");
    if (load === projectLoad) state.projects = projects;
  } catch { /* keep what we have */ }
  render();
}

export function select(id: string) {
  state.selected = id;
  state.mode = { kind: "view" };
  state.notice = null;
  // Started, not waited for, and before the draw: it marks an unread status as loading, so the
  // switch is drawn once. A second redraw of a long chat would keep the first off the screen.
  void refreshProject(id, false);
  render();
  // After the draw: it holds the task list as empty until it's read, and a draw then would call
  // every answered ask not filed yet.
  ensureBeadIds(id);
}

/** Why the last rename failed, until one goes through. */
let renameFailed: string | null = null;

export async function renameProject(id: string, name: string, subtitle: string, folder?: string) {
  try {
    await call("rename_project", { id, name, subtitle, ...(folder === undefined ? {} : { folder }) });
    // Only its own words: a newer notice about something else stays.
    if (renameFailed && state.notice === renameFailed) state.notice = null;
    renameFailed = null;
  } catch (e) {
    state.notice = renameFailed = (e as UiError).message;
  }
  if (state.mode.kind === "rename") state.mode = { kind: "view" };
  loadProjects();
}

export async function removeProject(p: Project) {
  // Forget only: the folder and its files are never touched.
  let note: string | null;
  try {
    note = await call<string | null>("remove_project", { id: p.id });
    forgetCardDrafts(p.id);
    forgetProjectDrafts(p.id);
  } catch (e) {
    showNotice((e as UiError).message);
    return;
  }
  if ("id" in state.mode && state.mode.id === p.id) state.mode = { kind: "view" };
  state.notice = `Removed “${p.name}” from Yoke. Its folder is untouched.${note ? ` ${note}` : ""}`;
  state.status.delete(p.id);
  loadProjects();
}

/** Forget one of the person's other Macs in Yoke, leaving the person where they are; resolves once
 *  the project list has been read again, or false when it couldn't forget it (the notice says why).
 *  Its agents keep running on that Mac. */
export async function forgetMac(p: Project): Promise<boolean> {
  let note: string | null;
  try {
    note = await call<string | null>("remove_project", { id: p.id });
    forgetCardDrafts(p.id);
    forgetProjectDrafts(p.id);
  } catch (e) {
    showNotice((e as UiError).message);
    return false;
  }
  // A view about it (a rename) ends; other views stay. A selection of it moves on with the list.
  if ("id" in state.mode && state.mode.id === p.id) state.mode = { kind: "view" };
  state.notice = `Forgot “${p.name}”. Its agents keep running on ${p.kitchen.host}.${note ? ` ${note}` : ""}`;
  state.status.delete(p.id);
  await loadProjects();
  return true;
}

export async function initBeads(p: Project) {
  try {
    await call("bd_init", { id: p.id });
  } catch (e) {
    state.notice = (e as UiError).message;
  }
  refreshProject(p.id);
}

/** Whether a project is being added: preparing its swarm can't be stopped, so another waits. */
let adding = false;

const STILL_ADDING: UiError = { kind: "busy", message: "Another project is still being added. Try again once it's in the list." };

/** Run `make`, which makes a project, unless one is being made already: the Add form can be open over
 *  setup, and two at once would leave two projects. The project is listed before another can be made,
 *  since setup asks the list whether there is one and reading it again takes a while. */
export async function makingProject(make: () => Promise<Project>): Promise<Project> {
  if (adding) throw STILL_ADDING;
  adding = true;
  try {
    const p = await make();
    state.projects = [...state.projects.filter((x) => x.id !== p.id), p];
    return p;
  } finally {
    adding = false;
  }
}

/** Add a project, and open it if `shown()` (its form is still on screen). A person who left the
 *  form stays where they went and is told how the add ended. */
export async function addProject(f: { name: string; folder: string; host: string; kitchen: string; storage?: import("./components/projectStorage").StorageRequest; withoutAgents?: boolean }, shown: () => boolean = () => true): Promise<UiError | null> {
  if (adding) return STILL_ADDING;
  try {
    const p = await makingProject(() => call<Project>("add_project", f));
    if (shown()) {
      state.mode = { kind: "view" };
      state.selected = p.id;
      state.notice = null;
    } else toast(`${p.name} was added.`);
    loadProjects();
    void noteLatest(p.id);
    return null;
  } catch (e) {
    if (!shown()) toast(`Couldn't add ${f.name}: ${plainWords(call, e, { from: "that Mac", failed: "Yoke couldn't set it up.", unconfirmed: "Add it again and stay on the form to see how to fix that." })}`);
    return e as UiError;
  }
}
