import memory from "../assets/whats-new/sections/memory-graphite.webp";
import chat from "../assets/whats-new/sections/chat-graphite.webp";
import swarm from "../assets/whats-new/sections/swarm-graphite.webp";
import settings from "../assets/whats-new/sections/settings-graphite.webp";
import { h } from "../dom";

const ARTWORK: Record<string, string> = {
  memory,
  "chat-and-task-details": chat,
  "your-swarm": swarm,
  "settings-and-updates": settings,
};

/** Bundled section art stays available offline and is selected by the real heading. */
export function sectionArtwork(key: string): HTMLElement | null {
  const art = Object.hasOwn(ARTWORK, key) ? ARTWORK[key] : null;
  return art ? h("div", { class: "section-artwork", "aria-hidden": "true" }, h("img", {
    src: art, alt: "", loading: key === "memory" ? "eager" : "lazy", decoding: "async",
    width: "1672", height: "941", "data-artwork": key,
  })) : null;
}
