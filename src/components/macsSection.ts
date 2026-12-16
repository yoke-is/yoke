// Settings' Macs: each other Mac Yoke runs swarms on, a line for one it can't reach, and Add a Mac.
// Read when Settings opens and every few seconds while it stays open.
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
    // The cause and Try again are on the project's own banner; here, only that it can't be reached.
    m.problem === null ? null : h("p", { class: "error" }, `Can't reach ${m.host}`),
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
  let reading = false;
  let stopped = false;
  const show = (next: string, rows: HTMLElement[]) => {
    // An unchanged read leaves the list as it is, keeping hover and focus.
    if (next === shown) return;
    shown = next;
    list.replaceChildren(...rows);
  };
  const read = async () => {
    // Over SSH a read can outlast the interval: one at a time, so an old answer never lands last.
    if (reading || stopped) return;
    reading = true;
    try {
      const macs = macsFrom(await call<KitchenCard[]>("kitchens_overview"));
      if (!stopped) show(JSON.stringify(macs), macs.map(line));
    } catch {
      // No old rows under a failed read: they may no longer be true.
      if (!stopped) show("failed", [h("li", { class: "muted", role: "status" }, "Couldn't check the other Macs")]);
    } finally {
      reading = false;
    }
  };
  void read();
  const timer = setInterval(() => void read(), EVERY_MS);
  return {
    element: h("section", { class: "macs-section" }, h("h2", {}, "Macs"), list, add, steps),
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
