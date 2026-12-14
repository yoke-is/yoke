// App state and the actions that change it. Components read `state` and call
// actions; every action ends by asking for a render.

import { invoke } from "@tauri-apps/api/core";
import { rememberRemote } from "./remoteStatus";
import type { View } from "./context";
import { ensureBeadIds, loadThreads } from "./chat";
import { noteLatest } from "./components/team";
import { toUiError, type KitchenStatus, type Project, type UiError } from "./logic";

export interface KitchenInfo {
  id: string;
  name: string;
  cwd: string | null;
  running: boolean;
}

export type Mode =
  | { kind: "view" }
  | { kind: "add" }
  | { kind: "rename"; id: string }
  | { kind: "settings" }
  | { kind: "kitchens" };

/** A guest's joined room, as the backend reports it. */
export interface Pending {
  id: string;
  text: string;
  context?: string;
  at: number;
  ack: { status: "sent" | "waiting" | "held" | "refused" | "failed"; message?: string; error?: string } | null;
}
export interface GuestView {
  room: string;
  member: string;
  name: string;
  connected: boolean;
  host_online: boolean;
  admitted: boolean;
  removed: boolean;
  /** The host deleted the room: it is gone for everyone. */
  deleted?: boolean;
  /** The guest is no longer in the host's organization. */
  left_org?: boolean;
  problem: string | null;
  /** Beads the host's snapshot left out to fit. */
  omitted_beads: number;
  outbox: Pending[];
}

export const state = {
  /** What this copy of Yoke is: it hosts projects, is a guest in a room, or hasn't chosen yet. */
  role: "host" as "host" | "guest" | "fresh",
  /** The joined room, for a guest. */
  joined: null as GuestView | null,
  /** Host setup's checklist is on screen: after choosing to host, until a folder is opened or it is skipped. */
  setup: false,
  /** The room relay answered its last check; until then, Invite and Join stay hidden. */
  relayUp: false,
  projects: [] as Project[],
  /** False until the first project list (or its error) arrives. */
  loaded: false,
  selected: null as string | null,
  view: (["board", "memory", "deploy"].includes(localStorage.getItem("yoke.view") ?? "") ? localStorage.getItem("yoke.view") : "chat") as View,
  mode: { kind: "view" } as Mode,
  loadError: null as UiError | null,
  notice: null as string | null,
  status: new Map<string, KitchenStatus | UiError | "loading">(),
  beads: new Map<string, boolean | UiError>(),
};

let renderFn: () => void = () => {};
export function onRender(fn: () => void) {
  renderFn = fn;
}
export function render() {
  renderFn();
}

export function selectedProject(): Project | undefined {
  return state.projects.find((p) => p.id === state.selected);
}

export async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw toUiError(e);
  }
}

export function setMode(mode: Mode) {
  state.mode = mode;
  if (mode.kind !== "view") state.notice = null;
  render();
}

export function setView(view: View) {
  state.view = view;
  localStorage.setItem("yoke.view", view);
  render();
}

export function showNotice(msg: string) {
  state.notice = msg;
  render();
}

export async function loadProjects() {
  try {
    state.projects = await call<Project[]>("list_projects");
    state.loadError = null;
    if (!state.projects.some((p) => p.id === state.selected)) state.selected = state.projects[0]?.id ?? null;
  } catch (e) {
    state.loadError = e as UiError;
  }
  state.loaded = true;
  render();
  void loadThreads(state.projects);
  if (state.selected) refreshProject(state.selected);
}

// Latest refresh per project; an older one that finishes late is dropped.
const refreshSeq = new Map<string, number>();

/** Store a status read begun now unless a refresh started since has the newer one. */
export function statusWriter(id: string) {
  const seq = refreshSeq.get(id) ?? 0;
  return (st: KitchenStatus | UiError) => {
    if ((refreshSeq.get(id) ?? 0) === seq) {
      state.status.set(id, st);
      const p = state.projects.find((p) => p.id === id);
      if (p && "agents" in st) rememberRemote(p);
    }
  };
}

export async function refreshProject(id: string) {
  const seq = (refreshSeq.get(id) ?? 0) + 1;
  refreshSeq.set(id, seq);
  if (!state.status.has(id)) state.status.set(id, "loading");
  render();
  const [st, beads] = await Promise.allSettled([
    call<KitchenStatus>("kitchen_status", { id }),
    call<boolean>("has_beads", { id }),
  ]);
  if (refreshSeq.get(id) !== seq) return;
  state.status.set(id, st.status === "fulfilled" ? st.value : (st.reason as UiError));
  const p = state.projects.find((p) => p.id === id);
  if (p && st.status === "fulfilled") rememberRemote(p);
  state.beads.set(id, beads.status === "fulfilled" ? beads.value : (beads.reason as UiError));
  // Discovery may have filled in a remote project's kitchen and folder.
  try {
    state.projects = await call<Project[]>("list_projects");
  } catch {
    /* keep what we have */
  }
  render();
}

export function select(id: string) {
  state.selected = id;
  state.mode = { kind: "view" };
  state.notice = null;
  render();
  refreshProject(id);
  ensureBeadIds(id);
}

export async function renameProject(id: string, name: string, subtitle: string) {
  try {
    await call("rename_project", { id, name, subtitle });
  } catch (e) {
    state.notice = (e as UiError).message;
  }
  state.mode = { kind: "view" };
  loadProjects();
}

export async function removeProject(p: Project) {
  // Forget only: the folder and its files are never touched.
  try {
    await call("remove_project", { id: p.id });
  } catch (e) {
    showNotice((e as UiError).message);
    return;
  }
  state.mode = { kind: "view" };
  state.notice = `Removed “${p.name}” from Yoke. Its folder is untouched.`;
  state.status.delete(p.id);
  loadProjects();
}

export async function initBeads(p: Project) {
  try {
    await call("bd_init", { id: p.id });
  } catch (e) {
    state.notice = (e as UiError).message;
  }
  refreshProject(p.id);
}

export async function addProject(f: { name: string; folder: string; host: string; kitchen: string }): Promise<UiError | null> {
  try {
    const p = await call<Project>("add_project", f);
    state.mode = { kind: "view" };
    state.selected = p.id;
    state.notice = null;
    loadProjects();
    void noteLatest(p.id);
    return null;
  } catch (e) {
    return e as UiError;
  }
}
