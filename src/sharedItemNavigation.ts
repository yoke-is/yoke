import { listen } from "@tauri-apps/api/event";
import { call, select, setView, state } from "./app";
import { forgetLeftCard, openSharedBead } from "./board";
import { isGuestIn, joinedIn } from "./role";
import { showInChat } from "./components/chatView";
import { threadLinked } from "./threadLogic";
import { toast } from "./components/toast";

export type SharedItemDestination = { project: string; kind: "message" | "task" | "epic"; id: string };

/** Navigate inside a project the current account already has open or available. */
export function openSharedItem({ project, kind, id }: SharedItemDestination): boolean {
  if (state.role === "fresh" || state.setup || !state.projects.some((p) => p.id === project)) return false;
  const room = joinedIn(project);
  if (isGuestIn(project) && (!room?.admitted || room.removed || room.deleted || room.left_org)) return false;
  // Before any draw: the card its Board was left on would be a step on the way.
  if (kind !== "message") forgetLeftCard(project);
  select(project);
  const missing = () => toast("This item isn't available in the project.");
  if (kind === "message") {
    const root = threadLinked(id);
    showInChat(project, root ?? id, missing, root !== null);
  }
  else {
    setView("board");
    openSharedBead(project, id, kind, missing);
  }
  return true;
}

/** What to say when a link names a project this Mac's Yoke doesn't have open. */
export function notHere({ kind }: SharedItemDestination): string {
  return kind === "message" ? "That message is in a project that isn't in Yoke on this Mac." : "Open this project before opening the shared item.";
}

/** Listen before taking the launch link so an opening during startup is picked up too. */
export async function watchSharedItemLinks(ready: Promise<unknown>) {
  const take = async () => {
    await ready;
    const destination = await call<SharedItemDestination | null>("take_shared_item_link").catch(() => null);
    if (destination && !openSharedItem(destination)) toast(notHere(destination));
  };
  await listen("shared-item-link", () => void take());
  await take();
}
