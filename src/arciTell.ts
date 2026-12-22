import { call, render, state } from "./app";
import { bannerAboutTask, tellAboutTask } from "./attention";
import type { Bead } from "./boardLogic";
import type { Member, MemberNames, MessageAuthor } from "./accountableLogic";
import type { ArciEntry } from "./arciPeople";
import { changesBetween, hostHears, noticeFor, taskState, type AddedToList, type ArciLists, type TaskChange, type TellWhy } from "./arciNotice";
import { askAboutTask } from "./components/taskAsks";
import { isGuestIn } from "./role";
import { signedInPerson } from "./signin";
import { addTaskNews, pruneTaskNews } from "./taskNews";
import { toldKey } from "./toldKey";

/** Project id → task id → its changes already told, so a list read late can't tell one twice. */
const told = new Map<string, Map<string, Set<string>>>();

/** Project id → its newest task list, as `noteTaskNews` was given it. */
const latest = new Map<string, readonly Bead[]>();

/** Take each fresh list of a project's tasks, the first after a launch too: the Inbox's task news
 *  that no longer holds leaves. Call before `tellArci` with the same list. */
export function noteTaskNews(projectId: string, beads: readonly Bead[]) {
  if (isGuestIn(projectId)) return;
  latest.set(projectId, beads);
  if (pruneTaskNews(projectId, beads)) render();
}

/** Tell the host of tasks in `projectId` that became blocked or finished between two reads, when
 *  they're Accountable for one or on its Informed list. A guest's list is cut to fit, so it tells
 *  no one: `tellGuest` does. */
export async function tellArci(projectId: string, before: readonly Bead[], after: readonly Bead[], messageAuthor?: MessageAuthor) {
  if (isGuestIn(projectId)) return;
  const mine = told.get(projectId) ?? new Map<string, Set<string>>();
  // Only tasks still listed can change again; the rest are forgotten so the map stays small.
  const listed = new Set(after.map((b) => b.id));
  for (const id of mine.keys()) if (!listed.has(id)) mine.delete(id);
  const changes = changesBetween(before, after).filter((c) => !mine.get(c.id)?.has(c.key));
  for (const c of changes) mine.set(c.id, (mine.get(c.id) ?? new Set()).add(c.key));
  if (mine.size) told.set(projectId, mine);
  else told.delete(projectId);
  if (!changes.length) return;
  const [host, room, chosen, lists] = await Promise.all([
    call<string>("host_name").catch(() => ""),
    call<{ members?: Member[]; member_names?: MemberNames } | null>("room_view", { id: projectId }).catch(() => null),
    call<Record<string, ArciEntry>>("accountable_list", { id: projectId }).catch(() => ({})),
    call<Record<string, ArciLists>>("arci_lists", { id: projectId }).catch(() => ({})),
  ]);
  const byId = new Map(after.map((b) => [b.id, b]));
  const members = Array.isArray(room?.members) ? room.members : [];
  const identity = { members, priorNames: room?.member_names, hostId: signedInPerson()?.user_id };
  const heard = changes.flatMap((change) => {
    const b = byId.get(change.id);
    const why = b ? hostHears(b, byId, chosen ?? {}, lists ?? {}, typeof host === "string" ? host : "", members, messageAuthor, identity) : null;
    return why ? [{ change, why }] : [];
  });
  // A later read may have come while this one waited: the Inbox keeps only what still holds.
  const now = latest.get(projectId) ?? after;
  const nowById = new Map(now.map((b) => [b.id, b]));
  const holds = heard.filter(({ change }) => {
    const b = nowById.get(change.id);
    return !!b && taskState(b, nowById) === change.to;
  });
  if (addTaskNews(projectId, holds, Date.now(), undefined, new Set(state.projects.map((p) => p.id)))) render();
  tell(projectId, heard, bannerAboutTask);
}

/** One notice for all of `heard`, so a second change can't replace the first on screen. */
function tell(projectId: string, heard: Parameters<typeof noticeFor>[0], say = tellAboutTask) {
  const notice = noticeFor(heard);
  if (!notice) return;
  const project = state.projects.find((p) => p.id === projectId);
  say(projectId, project ? `${notice.title} · ${project.name}` : notice.title, notice.body);
}

/** A change as the host's app sends it (`Change` in src-tauri/src/task_changes.rs). */
interface SentChange extends Pick<TaskChange, "id" | "title" | "to"> {
  at: number;
  /** Member id → why they are told. */
  tell: Record<string, TellWhy>;
}

/** Tell this guest, `member` in `room`, of the tasks that became blocked or finished and concern
 *  them, and of the tasks the host put them on the Consulted or Informed list of. The host's app
 *  sends its latest of both every time, so the last one told is kept. What changed before this
 *  Yoke's first look isn't news, so that look only notes where to start, and a browser gives it
 *  (`first`) even while the person is at another tab. */
export async function tellGuest(room: string, member: string) {
  const key = toldKey(room, member);
  const first = localStorage.getItem(key) === null;
  const sent = await call<(SentChange | AddedToList)[] | null>("room_task_changes", { id: room, first }).catch(() => null);
  if (!sent) return;
  const last = localStorage.getItem(key);
  const fresh = sent.filter((c) => c.at > Number(last));
  if (last !== null && !fresh.length) return;
  localStorage.setItem(key, String(Math.max(Number(last), ...fresh.map((c) => c.at))));
  if (last === null) return;
  const added = fresh.filter((c): c is AddedToList => "list" in c);
  const changes = fresh.filter((c): c is SentChange => !("list" in c));
  tell(room, changes.flatMap((c) => (c.tell[member] ? [{ change: c, why: c.tell[member] }] : [])));
  askAboutTask(room, added.filter((a) => a.to.includes(member)));
}
