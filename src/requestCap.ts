type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
import { capLine, limitToSave, type RequestCapView } from "./requestCapLogic";

// Each field's re-read of its limit, for the panel that keeps it across redraws.
const refreshers = new WeakMap<HTMLElement, () => void>();

/** Read `field`'s limit again: when its panel opens, or while its last read failed. */
export function refreshRequestCap(field: HTMLElement) {
  refreshers.get(field)?.();
}

const reason = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** Project details: how many requests from other people each of `project`'s agents on the
 * host's own Claude or Codex sign-in, or run by Hermes, takes a day, none until the host sets one. Each change saves at once,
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
      field.dataset.unread = "true";
      return;
    }
    delete field.dataset.unread;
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
      reads++;
      note.textContent = "";
      show(v);
    } catch (e) {
      note.textContent = reason(e);
      await read();
    }
  };
  const change = () => {
    if (!shown) return;
    const pick = limitToSave(input.value, off.checked);
    if ("wait" in pick) {
      input.disabled = false;
      input.focus();
      if (shown.per_day === null) {
        note.textContent = "Type how many a day, then press Return.";
      } else {
        // An emptied box saves nothing: the limit stays as saved, and says so.
        input.value = String(shown.per_day);
        note.textContent = `The limit stays at ${shown.per_day} a day until you type another number or tick No limit.`;
      }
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
  // Reads can overlap (a redraw's retry, an open, a refused save's re-read): only the latest
  // one's answer is shown.
  let reads = 0;
  let pending = 0;
  const read = () => {
    const mine = ++reads;
    pending++;
    return call<RequestCapView>("request_cap", { project }).finally(() => { pending--; }).then(
      (v) => {
        if (mine !== reads) return;
        if (note.textContent?.startsWith("Couldn't read")) note.textContent = "";
        show(v);
      },
      (e) => {
        if (mine !== reads) return;
        input.disabled = off.disabled = true;
        field.dataset.unread = "true";
        note.textContent = `Couldn't read this limit: ${reason(e)}`;
      },
    );
  };
  // A retry or an open waits for a read already on its way, so redraws can't starve it.
  refreshers.set(field, () => { if (pending === 0) void read(); });
  void read();
  return field;
}
