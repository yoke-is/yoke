// Bundled product marks; sources and licenses are in NOTICE-agent-icons.
import claude from "../assets/kinds/claudecode.svg?raw";
import codex from "../assets/kinds/codex.svg?raw";
import grok from "../assets/kinds/grok.svg?raw";
import hermes from "../assets/kinds/hermes.svg?raw";
import plow from "../assets/kinds/plow.svg?raw";
import muse from "../assets/kinds/muse.svg?raw";
import type { AgentType } from "../addAgent";
import { h } from "../dom";
import { trustedSvg } from "../trustedMarkup";

const marks: Record<AgentType["key"], string> = { claude, codex, hermes, grok, plow, muse };

export function agentTypeIcon(key: AgentType["key"]): HTMLElement {
  const el = h("span", { class: "product-icon", "aria-hidden": "true" });
  el.append(trustedSvg(marks[key]));
  el.querySelector("title")?.remove();
  return el;
}
