// Ship: its Board of pull requests, or Deploys, how the project ships.
import "../shipBoard.css";
import { render } from "../app";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { setShipTab, shipTab, type ShipTab } from "../shipTab";
import { deployView } from "./deployView";
import { shipBoardView } from "./shipBoardView";

/** Board | Deploys, at the start of Ship's bar. */
function shipTabs(): HTMLElement {
  const now = shipTab();
  const tab = (key: ShipTab, word: string) => {
    const b = focusKeyed(button(word, () => { setShipTab(key); render(); }), `ship-tab:${key}`);
    b.setAttribute("aria-pressed", String(now === key));
    return b;
  };
  return h("div", { class: "sub-seg", role: "group", "aria-label": "Ship views" }, tab("board", "Board"), tab("deploys", "Deploys"));
}

export function shipView(p: Project): HTMLElement {
  if (shipTab() === "board") return shipBoardView(p, shipTabs());
  const main = deployView(p);
  main.prepend(h("div", { class: "sub-bar ship-bar" }, shipTabs()));
  return main;
}
