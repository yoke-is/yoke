import { call, state } from "./app";
import { tellAboutTask } from "./attention";
import type { Bead } from "./boardLogic";
import type { Member } from "./accountableLogic";
import { changesBetween, hostHears, noticeFor, type ArciLists } from "./arciNotice";

/** Changes already told, so a list read late can't tell one twice. */
const told = new Set<string>();

/** Tell the host of tasks in `projectId` that became blocked or finished between two reads, when
 *  they're Accountable for one or on its Informed list. Guests' Macs tell no one. */
export async function tellArci(projectId: string, before: readonly Bead[], after: readonly Bead[]) {
  if (state.role === "guest") return;
  const changes = changesBetween(before, after).filter((c) => !told.has(`${projectId}|${c.key}`));
  if (!changes.length) return;
  for (const c of changes) told.add(`${projectId}|${c.key}`);
  const [host, room, chosen, lists] = await Promise.all([
    call<string>("host_name").catch(() => ""),
    call<{ members?: Member[] } | null>("room_view", { id: projectId }).catch(() => null),
    call<Record<string, string>>("accountable_list", { id: projectId }).catch(() => ({})),
    call<Record<string, ArciLists>>("arci_lists", { id: projectId }).catch(() => ({})),
  ]);
  const byId = new Map(after.map((b) => [b.id, b]));
  const members = Array.isArray(room?.members) ? room.members : [];
  for (const c of changes) {
    const b = byId.get(c.id);
    const why = b ? hostHears(b, byId, chosen ?? {}, lists ?? {}, typeof host === "string" ? host : "", members) : null;
    if (!why) continue;
    const { title, body } = noticeFor(c, why);
    const project = state.projects.find((p) => p.id === projectId);
    tellAboutTask(projectId, project ? `${title} · ${project.name}` : title, body);
  }
}
