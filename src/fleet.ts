import { settingsHelp } from "./settingsDetails";
import { button, h } from "./dom";
import type { Call } from "./settings";
import { macView, type FleetMac } from "./fleetLogic";

/** What the last read found; kept across redraws of Settings. */
let found: FleetMac[] | undefined;
let reading = false;
let failed: string | undefined;
/** The section on screen: a redraw of Settings during a read makes a new one, which the read's
 *  end must repaint rather than the one it started from. */
let live: (() => void) | undefined;

/**
 * Every Mac Yoke reaches: its agents, room for more, queued tickets and the tasks its agents
 * hold. Read only when the person presses Read, so Settings starts no probe by itself.
 */
export function fleetSection(call: Call): HTMLElement {
  const box = h("section", { class: "fleet" });
  const draw = () => {
    const read = button(reading ? "Reading…" : found ? "Read again" : "Read your Macs", () => void run(), "fleet-read");
    read.disabled = reading;
    box.replaceChildren(
      h("h3", {}, "Agents and room on your Macs"),
      h("p", { class: "help" }, "Each Mac's agents, room for more, queue and claimed tasks."),
      settingsHelp("Read asks each Mac Yoke reaches, over the connection it already uses for it, how many agents are working, idle or blocked, how much room its memory and CPU leave for more, whether its disk has room for a build, how many tickets wait, and which tasks its agents hold. It starts and changes nothing. A Mac that doesn't answer within a minute shows as unknown, with why."),
      h("div", { class: "row" }, read),
      ...(failed ? [h("p", { role: "alert" }, failed)] : []),
      ...(found ? [h("ul", { class: "fleet-macs" }, ...found.map(mac))] : []),
    );
  };
  const mac = (m: FleetMac) => {
    const v = macView(m);
    return h("li", { class: "fleet-mac" },
      h("h4", {}, v.name),
      ...v.lines.map((l) => h("p", { class: "help" }, l)),
      ...(v.claims.length ? [h("ul", { class: "fleet-claims" }, ...v.claims.map((c) => h("li", {}, c)))] : []),
    );
  };
  const run = async () => {
    if (reading) return;
    reading = true; failed = undefined; draw();
    try { found = await call<FleetMac[]>("fleet_read"); }
    catch (e) {
      const err = e as { kind?: string; message?: string } | null;
      failed = err?.kind === "stopped" && err.message ? err.message : "Couldn't read your Macs. Try again.";
    }
    finally { reading = false; live?.(); }
  };
  live = draw;
  draw();
  return box;
}
