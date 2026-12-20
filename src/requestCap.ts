import type { Call } from "./settings";
import { REQUEST_CAP_DEFAULT, capLine, limitToSave, type RequestCapView } from "./requestCapLogic";

const reason = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Settings → Autonomy: how many requests from other people each agent on the host's own
 * subscription takes a day. Each change saves at once, with Undo. */
export function requestCapField(call: Call): HTMLElement {
  const field = document.createElement("div");
  field.className = "request-cap";
  const label = document.createElement("label");
  label.className = "field";
  label.textContent = "Requests from others per agent per day";
  const input = document.createElement("input");
  input.type = "number";
  input.min = "1";
  input.className = "request-cap-limit";
  input.setAttribute("aria-label", "Requests from others per agent per day");
  label.append(input);
  const offLabel = document.createElement("label");
  offLabel.className = "check";
  const off = document.createElement("input");
  off.type = "checkbox";
  off.className = "request-cap-off";
  offLabel.append(off, "Off (no limit)");
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "request-cap-undo";
  undo.textContent = "Undo";
  undo.hidden = true;
  const line = document.createElement("p");
  line.className = "help";
  const note = document.createElement("p");
  note.className = "help";
  note.setAttribute("role", "status");
  const row = document.createElement("div");
  row.className = "row";
  row.append(undo);
  field.append(label, offLabel, row, line, note);

  let shown: RequestCapView | null = null;
  const show = (v: RequestCapView | null) => {
    if (!v) {
      input.disabled = off.disabled = true;
      note.textContent = "Couldn't read this limit.";
      return;
    }
    shown = v;
    off.disabled = false;
    off.checked = v.per_day === null;
    input.disabled = v.per_day === null;
    // Off since before this window: unticking it offers the default rather than an empty box.
    input.value = String(v.per_day ?? (input.value || REQUEST_CAP_DEFAULT));
    undo.hidden = !v.can_undo;
    line.textContent = capLine(v);
  };
  const run = async (command: string, args: Record<string, unknown>) => {
    try {
      const v = await call<RequestCapView>(command, args);
      note.textContent = "";
      show(v);
    } catch (e) {
      note.textContent = reason(e);
      await call<RequestCapView>("request_cap").then(show, () => {});
    }
  };
  const change = () => {
    if (!shown) return;
    const pick = limitToSave(input.value, off.checked);
    if ("error" in pick) {
      note.textContent = pick.error;
      // The box keeps what was typed, so it can be fixed; Off goes back to what is saved.
      off.checked = shown.per_day === null;
      input.disabled = off.checked;
      return;
    }
    void run("request_cap_set", { perDay: pick.per_day, expect: shown.changes });
  };
  input.addEventListener("change", change);
  off.addEventListener("change", change);
  undo.addEventListener("click", () => shown && void run("request_cap_undo", { expect: shown.changes }));
  void call<RequestCapView>("request_cap").then(show, (e) => {
    input.disabled = off.disabled = true;
    note.textContent = `Couldn't read this limit: ${reason(e)}`;
  });
  return field;
}
