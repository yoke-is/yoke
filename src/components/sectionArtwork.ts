import memory from "../assets/whats-new/sections/memory-graphite.png";
import chat from "../assets/whats-new/sections/chat-graphite.png";
import swarm from "../assets/whats-new/sections/swarm-graphite.png";
import settings from "../assets/whats-new/sections/settings-graphite.png";
import { h } from "../dom";

const ARTWORK: Record<string, { src: string; alt: string }> = {
  memory: { src: memory, alt: "Graphite drawing: exploring connected project memories in an open notebook" },
  "chat-and-task-details": { src: chat, alt: "Graphite drawing: teammates collect an image from chat into a task's media" },
  "your-swarm": { src: swarm, alt: "Graphite drawing: a project branches into worker agents above named terminal tabs" },
  "settings-and-updates": { src: settings, alt: "Graphite drawing: choosing autonomy settings and a safe time to update" },
};

/** Bundled section art stays available offline and is selected by the real heading. */
export function sectionArtwork(key: string): HTMLElement | null {
  const art = Object.hasOwn(ARTWORK, key) ? ARTWORK[key] : null;
  return art ? h("div", { class: "section-artwork" }, h("img", {
    src: art.src, alt: art.alt, loading: "eager", decoding: "async",
    width: "1672", height: "941", "data-artwork": key,
  })) : null;
}
