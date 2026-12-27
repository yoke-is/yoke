// The web app's step for someone whose own address can't take invites yet, as when it came with their
// GitHub account: Yoke emails it a code and they type it here (`relay/src/addressProof.ts`).
import { call, render } from "../app";
import { button, h } from "../dom";
import type { UiError } from "../logic";

/** What each address's step is at. `field` stays one element through redraws, with what is typed in it. */
interface Step { sent: boolean; field: HTMLInputElement; busy: boolean; error: string | null }
const steps = new Map<string, Step>();

function stepOf(address: string): Step {
  const had = steps.get(address);
  if (had) return had;
  const field = h("input", { name: "address-code", "aria-label": `Code sent to ${address}`, inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", pattern: "[0-9]{6}", placeholder: "6-digit code", required: "" }) as HTMLInputElement;
  const step: Step = { sent: false, field, busy: false, error: null };
  steps.set(address, step);
  return step;
}

async function run(step: Step, act: () => Promise<unknown>) {
  if (step.busy) return;
  Object.assign(step, { busy: true, error: null });
  render();
  try {
    await act();
  } catch (error) {
    step.error = (error as UiError).message;
  } finally {
    step.busy = false;
    render();
  }
}

/** The row for one address. It shows whether or not anyone invited them, so it never says that an
 *  invite waits. `proved` reads the invites again. */
export function proveAddress(address: string, proved: () => Promise<void>, close: HTMLElement | null): HTMLElement {
  const step = stepOf(address);
  const done = async () => {
    steps.delete(address);
    await proved();
  };
  const send = async () => {
    await run(step, async () => {
      const answer = await call<{ proved?: boolean }>("web_send_address_code", { address });
      if (answer.proved) return done();
      step.sent = true;
      step.field.value = "";
    });
    if (step.sent && !step.error) step.field.focus();
  };
  const alert = step.error ? h("span", { class: "error", role: "alert" }, step.error) : null;
  if (!step.sent) {
    const ask = button(step.busy ? "Sending…" : "Email me a code", () => void send(), "btn");
    ask.disabled = step.busy;
    return h("div", {}, h("span", {}, `Invited by email at ${address}? Yoke needs to check that you read its mail first.`), ask, close, alert);
  }
  const check = h("button", { type: "submit", class: "btn primary" }, step.busy ? "Checking…" : "Check code") as HTMLButtonElement;
  const again = button("Send a new code", () => void send(), "link");
  check.disabled = again.disabled = step.busy;
  const form = h("form", {}, h("span", {}, `Yoke sent a code to ${address}.`), step.field, check, again, close, alert);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void run(step, async () => {
      await call("web_prove_address", { address, code: step.field.value });
      await done();
    });
  });
  return form;
}
