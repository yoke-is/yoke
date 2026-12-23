// An agent kind's mark, inline so it takes the text colour (its status colour, dimmed when idle).
// Marks from @lobehub/icons-static-svg 1.107.0 (MIT, LICENSES/MIT-lobehub-icons.txt); they are
// their owners' trademarks, used only to say which tool runs an agent.
import antigravity from "../assets/kinds/antigravity.svg?raw";
import claude from "../assets/kinds/claudecode.svg?raw";
import codex from "../assets/kinds/codex.svg?raw";
import gemini from "../assets/kinds/gemini.svg?raw";
import grok from "../assets/kinds/grok.svg?raw";
import type { Kind, KindKey } from "../agentLogic";
import { h } from "../dom";
import { trustedSvg } from "../trustedMarkup";

const SVG: Record<KindKey, string> = { claude, codex, gemini, antigravity, grok };

/** `name`: what a hover and a screen reader say, where the mark stands for one agent. */
export function kindIcon(k: Kind, name = k.label): HTMLElement {
  const span = h("span", { class: "kind", title: name, role: "img", "aria-label": name });
  // Bundled files from this repo, not data from an agent.
  span.append(trustedSvg(SVG[k.key]));
  span.querySelector("title")?.remove();
  return span;
}
