import { button, h } from "../dom";
import type { UiError } from "../logic";

/** A member's new device waiting for the host, as the host's app lists it. Its code is never here:
 *  the host types the one the member reads out. */
export interface DeviceAskRow {
  id: string;
  member: string;
  device: string;
  /** When its code came, in ms. */
  at: number;
  matched: boolean;
}

/** Where a joined project stands with the host confirming this Mac. */
export interface DeviceView {
  step: "needed" | "asked" | "code" | "confirmed" | "failed";
  code: string | null;
}

/** A joined project's own ask, among the host's rows. */
const guestAsk = (room: string) => `guest\n${room}`;

/** Asks with a call out, and what the last one said when it failed, by ask. */
const busy = new Set<string>();
const errors = new Map<string, string>();
/** What is typed so far in each ask's code field, which every redraw builds again. */
const typing = new Map<string, string>();
/** The code last sent for each ask, so a space typed after it doesn't count as another try. */
const sent = new Map<string, string>();

/** Runs one of an ask's calls: its row's controls wait, and a failure shows in the row. */
async function during(id: string, f: () => Promise<void>, redraw: () => void) {
  if (busy.has(id)) return;
  busy.add(id);
  errors.delete(id);
  redraw();
  try {
    await f();
  } catch (e) {
    errors.set(id, (e as UiError).message);
  } finally {
    busy.delete(id);
    redraw();
  }
}

const digits = (s: string) => s.replace(/\s/g, "");
export const spacedCode = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** The host's list of waiting devices: one row each, with its own code field and Admit. */
export function deviceAskRows(
  rows: readonly DeviceAskRow[],
  nameOf: (member: string) => string,
  calls: { check(id: string, code: string): Promise<void>; admit(id: string): Promise<void> },
  redraw: () => void,
): HTMLElement[] {
  for (const kept of [errors, typing, sent]) for (const id of kept.keys()) if (!id.startsWith(guestAsk("")) && !rows.some((r) => r.id === id)) kept.delete(id);
  return rows.map((r) => {
    const name = nameOf(r.member);
    const waits = busy.has(r.id);
    const error = errors.get(r.id);
    const code = h("input", {
      class: "device-ask-code", type: "text", inputmode: "numeric", autocomplete: "off", maxlength: "7",
      placeholder: "000 000", "aria-label": `Code on ${name}'s new device, ${r.device || "unnamed"}`,
    }) as HTMLInputElement;
    code.dataset.draft = `device-ask\n${r.id}`;
    code.value = typing.get(r.id) ?? "";
    code.readOnly = waits;
    // The field this one replaces is still on screen while a redraw builds it: take its focus and caret.
    const old = document.activeElement;
    if (old instanceof HTMLInputElement && old.dataset.draft === code.dataset.draft) {
      const caret = old.selectionStart;
      queueMicrotask(() => {
        if (!code.isConnected) return;
        code.focus();
        code.setSelectionRange(caret, caret);
      });
    }
    code.addEventListener("input", () => {
      typing.set(r.id, code.value);
      const typed = digits(code.value);
      if (!/^\d{6}$/.test(typed)) return void sent.delete(r.id);
      if (busy.has(r.id) || sent.get(r.id) === typed) return;
      sent.set(r.id, typed);
      void during(r.id, () => calls.check(r.id, typed), redraw);
    });
    const admit = button("Admit", () => void during(r.id, () => calls.admit(r.id), redraw), "btn primary device-ask-admit") as HTMLButtonElement;
    admit.disabled = waits || !r.matched;
    admit.setAttribute("aria-label", `Admit ${name}'s new device`);
    const at = new Date(r.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return h(
      "div",
      { class: "device-ask" },
      h("div", { class: "device-ask-who" },
        h("b", {}, `${name} wants this project on a new device`),
        h("span", { class: "share-person-role" }, r.device ? `${r.device} · ${at}` : at)),
      r.matched
        ? h("p", { class: "device-ask-matched", role: "status" }, `Code matches. Tell ${name} so they can press “The owner sees this code”, then press Admit.`)
        : h("p", { class: "muted" }, `Call ${name} or ask in person for the code on that device, and type it here.`),
      h("div", { class: "device-ask-do" }, r.matched ? null : code, admit),
      error ? h("p", { class: "device-ask-error", role: "alert" }, error) : null,
    );
  });
}

/** Joined project `room`'s notice while the host needs to confirm this Mac. */
export function deviceNotice(room: string, v: DeviceView, calls: { ask(): Promise<void>; confirm(): Promise<void> }, redraw: () => void): HTMLElement {
  const id = guestAsk(room);
  const waits = busy.has(id);
  const act = (label: string, f: () => Promise<void>, cls: string) => {
    const b = button(label, () => void during(id, f, redraw), cls) as HTMLButtonElement;
    b.disabled = waits;
    return b;
  };
  const code = v.code ? h("b", { class: "device-code" }, spacedCode(v.code)) : null;
  const again = () => act("Start over", calls.ask, "link device-again");
  type Said = [say: (Node | string | null)[], ...controls: HTMLElement[]];
  const steps: Record<DeviceView["step"], () => Said> = {
    needed: () =>
      [["The owner needs to confirm this Mac before you can read new messages or send any."], act("Ask the owner", calls.ask, "btn primary")],
    asked: () =>
      [["Asked the owner's Mac. A code shows here when it answers, which it does while Yoke is open there."], again()],
    code: () =>
      [["Read this code to the owner by call or in person: ", code, ". Press the button only once they say their Yoke shows “Code matches”."],
        act("The owner sees this code", calls.confirm, "btn primary"), again()],
    confirmed: () =>
      [["You confirmed ", code, ". New messages open here once the owner presses Admit."], again()],
    failed: () => [["Asking the owner broke off."], again()],
  };
  const [say, ...controls] = steps[v.step]();
  const error = errors.get(id);
  return h("div", { class: "banner device-notice" }, h("span", { class: "device-notice-say" }, ...say, error ? h("span", { class: "device-ask-error", role: "alert" }, ` ${error}`) : null), h("span", { class: "device-notice-do" }, ...controls));
}
