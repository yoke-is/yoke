// Settings' Macs: each other Mac Yoke runs swarms on, a line for one it can't reach, and Add a Mac.
// Read when Settings opens and every few seconds while it stays open.
import { problemDetail } from "../logic";
import { button, h } from "../dom";
import { macsFrom, type KitchenCard, type MacLine } from "../kitchensLogic";
import { workerSetup, workerSetupShown } from "./workerSetup";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const EVERY_MS = 10_000;

function line(m: MacLine): HTMLElement {
  return h(
    "li",
    {},
    h("strong", {}, m.host),
    // Only the reason, in the app's words; never a raw error.
    m.problem === null ? null : h("p", { class: "error" }, m.problem ? `Can't reach ${m.host}: ${problemDetail(m.host, m.problem)}` : `Can't reach ${m.host}.`),
  );
}

/** The section, and a stop for its reads (Settings calls it when it closes). */
export function macsSection(call: Call): { element: HTMLElement; stop: () => void } {
  const list = h("ul", { class: "macs" });
  let adding = false;
  const steps = h("div", { id: "mac-setup" }, workerSetup());
  steps.hidden = true;
  const add = button("Add a Mac", () => {
    adding = !adding;
    steps.hidden = !adding;
    add.setAttribute("aria-expanded", String(adding));
    if (adding) workerSetupShown();
  }, "btn");
  add.setAttribute("aria-expanded", "false");
  add.setAttribute("aria-controls", "mac-setup");
  let shown = "";
  const read = async () => {
    try {
      const macs = macsFrom(await call<KitchenCard[]>("kitchens_overview"));
      // An unchanged read leaves the list as it is, keeping hover and focus.
      const next = JSON.stringify(macs);
      if (next === shown) return;
      shown = next;
      list.replaceChildren(...macs.map(line));
    } catch {
      // The list keeps its last read; a project on an unreachable Mac says so in its own view.
    }
  };
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h("section", { class: "macs-section" }, h("h2", {}, "Macs"), list, add, steps),
    stop: () => clearInterval(timer),
  };
}
