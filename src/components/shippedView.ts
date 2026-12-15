import { setView } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";

/** What this project has shipped. Until products are listed, it points to Deploy, where live previews are. */
export function shippedView(_p: Project): HTMLElement {
  return h("main", { class: "shipped empty" }, h("p", {}, "Live previews are in ", button("Deploy", () => setView("deploy"), "link"), " for now."));
}
