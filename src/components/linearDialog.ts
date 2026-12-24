import { call } from "../app";
import { h } from "../dom";
import type { Project, UiError } from "../logic";

/** Takes a project whose Board already uses Linear back to Beads. Nothing connects a new one. */
export function linearForm(p: Project, changed: (tracker: "beads" | "linear") => void) {
  const status = h("p", { class: "hire-status", role: "status" });
  const submit = h("button", { type: "submit", class: "btn primary" }, "Switch back to Beads");
  const form = h("form", { class: "linear-form" },
    h("p", { class: "help" }, "This Board uses Linear. Switching back removes the saved Linear key for this project and reopens its local tasks. Issues in Linear stay where they are. Yoke no longer connects projects to Linear, so you can’t switch to it again."),
    h("div", { class: "row" }, submit), status);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    status.textContent = "Switching trackers…";
    try {
      changed(await call<"beads" | "linear">("change_task_tracker", { id: p.id, selection: null }));
    } catch (e) {
      status.textContent = (e as UiError)?.message || "Couldn’t switch back to Beads. Try again.";
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}
