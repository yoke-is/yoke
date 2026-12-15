import { settingsHelp } from "./settingsDetails";
import { button, h } from "./dom";
import type { Call } from "./settings";

export interface CapacityEstimate {
  agents: number;
  complete: boolean;
  hosts: { host: string; agents: number | null }[];
}

/** Explicit refresh avoids background probes while Settings is closed. */
export function capacitySection(call: Call): HTMLElement {
  const result = h("div", { "aria-live": "polite" }, "Not measured yet.");
  const refresh = button("Estimate available room", async () => {
    refresh.disabled = true;
    result.textContent = "Checking your Macs…";
    try {
      const estimate = await call<CapacityEstimate>("capacity_estimate");
      const measured = estimate.complete || estimate.hosts.some(host => host.agents !== null);
      const headline = measured ? `${estimate.complete ? "About" : "Known Macs: about"} ${estimate.agents} agents` : "Capacity unavailable";
      result.replaceChildren(
        h("p", {}, headline),
        ...estimate.hosts.map(host => h("p", {}, `${host.host === "local" ? "This Mac" : host.host}: ${host.agents === null ? "unavailable" : `about ${host.agents} agents`}`)),
      );
    } catch {
      result.textContent = "Couldn't estimate available room. Try again.";
    } finally {
      refresh.disabled = false;
    }
  });
  return h("section", {},
    h("h2", {}, "Agent capacity"),
    settingsHelp("Approximate room for additional agents from current CPU and memory headroom. Allows 2 GB and a quarter core per agent, with reserves for other work. Builds have their own queue. This does not start or stop agents."),
    refresh, result,
  );
}
