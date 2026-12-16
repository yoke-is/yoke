import { call, state } from "./app";
import { tellAboutTask } from "./attention";
import type { Bead } from "./boardLogic";
import type { Member, MessageAuthor } from "./accountableLogic";
import { changesBetween, hostHears, noticeFor, type ArciLists } from "./arciNotice";

/** Project id → task id → its changes already told, so a list read late can't tell one twice. */
const told = new Map<string, Map<string, Set<string>>>();

/** Tell the host of tasks in `projectId` that became blocked or finished between two reads, when
 *  they're Accountable for one or on its Informed list. Guests' Macs tell no one. */
export async function tellArci(projectId: string, before: readonly Bead[], after: readonly Bead[], messageAuthor?: MessageAuthor) {
  if (state.role === "guest") return;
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
    call<{ members?: Member[] } | null>("room_view", { id: projectId }).catch(() => null),
    call<Record<string, string>>("accountable_list", { id: projectId }).catch(() => ({})),
    call<Record<string, ArciLists>>("arci_lists", { id: projectId }).catch(() => ({})),
  ]);
  const byId = new Map(after.map((b) => [b.id, b]));
  const members = Array.isArray(room?.members) ? room.members : [];
  const heard = changes.flatMap((change) => {
    const b = byId.get(change.id);
    const why = b ? hostHears(b, byId, chosen ?? {}, lists ?? {}, typeof host === "string" ? host : "", members, messageAuthor) : null;
    return why ? [{ change, why }] : [];
  });
  // One notice for the read, so a second change can't replace the first on screen.
  const notice = noticeFor(heard);
  if (!notice) return;
  const project = state.projects.find((p) => p.id === projectId);
  tellAboutTask(projectId, project ? `${notice.title} · ${project.name}` : notice.title, notice.body);
}
