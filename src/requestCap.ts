type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
import { capLine, limitToSave, type RequestCapView } from "./requestCapLogic";

const reason = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Project details: how many requests from other people each of `project`'s agents on the
 * host's own subscription takes a day, none until the host sets one. Each change saves at once,
 * with Undo. */
export function requestCapField(call: Call, project: string): HTMLElement {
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
  offLabel.append(off, "No limit");
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "request-cap-undo link";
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
    input.value = v.per_day === null ? "" : String(v.per_day);
    undo.hidden = !v.can_undo;
    line.textContent = capLine(v);
  };
  const run = async (command: string, args: Record<string, unknown>) => {
    try {
      const v = await call<RequestCapView>(command, { project, ...args });
      note.textContent = "";
      show(v);
    } catch (e) {
      note.textContent = reason(e);
      await call<RequestCapView>("request_cap", { project }).then(show, () => {});
    }
  };
  const change = () => {
    if (!shown) return;
    const pick = limitToSave(input.value, off.checked);
    if ("wait" in pick) {
      input.disabled = false;
      note.textContent = "Type how many a day, then press Return.";
      input.focus();
      return;
    }
    if ("error" in pick) {
      note.textContent = pick.error;
      // The box keeps what was typed, so it can be fixed; No limit goes back to what is saved.
      off.checked = shown.per_day === null;
      input.disabled = off.checked;
      return;
    }
    void run("request_cap_set", { perDay: pick.per_day, expect: shown.changes });
  };
  input.addEventListener("change", change);
  off.addEventListener("change", change);
  undo.addEventListener("click", () => shown && void run("request_cap_undo", { expect: shown.changes }));
  void call<RequestCapView>("request_cap", { project }).then(show, (e) => {
    input.disabled = off.disabled = true;
    note.textContent = `Couldn't read this limit: ${reason(e)}`;
  });
  return field;
}
