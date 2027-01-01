import type { Call } from "./settings";
import { autoRetire } from "./agents";
import { staffingRead } from "./components/staffingNote";
import { h } from "./dom";
import { settingsHelp } from "./settingsDetails";

interface Staffing { enabled: boolean; announce?: boolean; note: string; last: unknown | null; pending: unknown | null }
/** Staffing is on until the person turns it off; failed requests reload the backend before showing a saved preference. */
export function autoscaleSection(call: Call): HTMLElement {
  const section = document.createElement("section");
  const title = h("h2", {}, "Automatic staffing");
  const label = document.createElement("label"); label.className = "check";
  const enabled = document.createElement("input"); enabled.type = "checkbox"; enabled.disabled = true;
  enabled.setAttribute("aria-label", "Automatic staffing");
  label.append(enabled, "Add agents for ready work and retire idle agents Yoke added");
  const note = document.createElement("p"); note.className = "help"; note.setAttribute("role", "status");
  const undo = document.createElement("button"); undo.type = "button"; undo.textContent = "Undo last staffing change"; undo.disabled = true; undo.hidden = true;
  const refresh = document.createElement("button"); refresh.type = "button"; refresh.textContent = "Refresh staffing status";
  let saved: Staffing | null = null;
  const show = (s: Staffing) => { saved = s; staffingRead(s); enabled.checked = s.enabled; enabled.disabled = false; undo.hidden = !s.last; undo.disabled = !!s.pending; note.textContent = s.note || (s.enabled ? "Automatic staffing is on. It waits for ready work and spare capacity." : "Automatic staffing is off."); };
  const run = async (command: string, args?: Record<string, unknown>) => {
    enabled.disabled = true; undo.disabled = true; refresh.disabled = true;
    try { if (command === "autoscale_set" && args?.enabled) await call("autoscale_kept", { kept: [...autoRetire.kept] }); const s = await call<Staffing>(command, args); if (!s) throw new Error("Unavailable"); show(s); }
    catch (error) {
      let confirmed = false;
      if (command !== "autoscale_state") {
        try { const current = await call<Staffing>("autoscale_state"); if (current) { show(current); confirmed = true; } } catch { /* Keep the last confirmed display if the backend is unreachable. */ }
      }
      if (!confirmed && saved) show(saved);
      if (!confirmed && command === "autoscale_undo") { enabled.disabled = true; undo.disabled = true; }
      const reason = typeof error === "string" ? error : error && typeof error === "object" && "message" in error ? String(error.message) : "";
      const last = saved?.last;
      const name = last && typeof last === "object" && "name" in last && typeof last.name === "string" ? last.name : "That agent";
      note.textContent = /(?:This|That) agent is kept/i.test(reason) ? (confirmed ? `${name} is kept. Turn off Keep before Undo.` : "An agent is kept. Refresh staffing status before changing Keep or retrying Undo.")
        : /message may still wait/i.test(reason) ? (confirmed ? `${name} may still have a message to answer. Try Undo again once it is answered or cancelled.` : "The agent may still have a message to answer. Once it is answered or cancelled, refresh staffing status, then try Undo again.")
        : "Staffing settings could not be updated. Check the swarm and try again.";
    }
    finally { refresh.disabled = false; }
  };
  enabled.addEventListener("change", () => { void run("autoscale_set", { enabled: enabled.checked }); });
  undo.addEventListener("click", () => { void run("autoscale_undo"); });
  refresh.addEventListener("click", () => { void run("autoscale_state"); });
  section.append(title, label, settingsHelp("On by default. Across your Macs, Yoke mixes signed-in Codex and Claude agents within each Mac's CPU and memory budget. It changes one agent at a time, waits ten idle minutes before retiring its own agents, and leaves your other agents alone. Stop pauses staffing. Autonomy must allow medium-risk actions. Undo switches staffing off; an agent that is busy, kept or, for up to a day, has a follow-up message Yoke may still have to send again cannot be retired."), note, undo, refresh);
  void run("autoscale_state");
  return section;
}
