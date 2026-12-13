// Resolve only recorded provenance: chat lines still present, named tasks, and their ancestors.
import type { Bead } from "./boardLogic";
import { beadFinder, chatKey, type Item } from "./memoryLogic";
import type { ChatEvent, Turn } from "./thread";

export function memoryLinks(item: Item, beads: Bead[], turns: Turn[], events: ChatEvent[]): { beads: string[]; chats: string[] } {
  const chats = new Set<string>();
  const primary = chatKey(turns, item.message, item.messageAt);
  if (primary) chats.add(primary);
  const ids = new Set(item.turnIds ?? []);
  for (const event of events) {
    const origin = event.type === "sent" ? `sent-${event.id}`
      : event.type === "reply" && event.is_final ? `reply-${event.id}-${event.file}`
      : event.type === "posted" ? `posted-${event.id}`
      : event.type === "bot" && event.role === "me" ? `bot-${event.id}`
      : event.type === "bot" && event.role === "bot" ? `bot-${event.id}-${event.at}` : null;
    if (!origin || !ids.has(origin)) continue;
    const key = chatKey(turns, event.id, event.at);
    if (key) chats.add(key);
  }
  const byId = new Map(beads.map((b) => [b.id, b]));
  const refs = beadFinder(new Set(byId.keys()));
  const linked = new Set(item.beads.filter((id) => byId.has(id)));
  for (const key of chats) {
    const [id, reply] = key.split("#");
    const turn = turns.find((t) => t.id === id)!;
    const text = reply === undefined ? turn.text : turn.replies[Number(reply)]?.text ?? "";
    for (const id of refs(text)) linked.add(id);
  }
  // A seen set also bounds malformed cyclic parent chains.
  for (const id of linked) {
    const parent = byId.get(id)?.parent;
    if (parent && byId.has(parent)) linked.add(parent);
  }
  return { beads: [...linked], chats: [...chats] };
}
