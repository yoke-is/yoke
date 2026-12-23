import { call, refreshProject, showNotice } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { plainWords, type Project } from "../logic";
import { RESTART_FAILED, RESTART_STARTING, type Restart } from "../kitchenRestartLogic";

/** The agents panel's note while Yoke starts a project's agents again, or after it couldn't: plain
 *  words, a Try again, and kitchen's own error only under Details. `says` words it for agents that
 *  aren't the panel's own project's. */
export function restartNote(p: Project, r: Restart, says = r.state === "starting" ? RESTART_STARTING : RESTART_FAILED): HTMLElement {
  if (r.state === "starting") return h("p", { class: "note restart-note", role: "status" }, says);
  const retry = withContext(
    button("Try again", () => void tryAgain(p), "btn restart-retry"),
    controlContext(`Start ${p.name}'s agents again`, p),
  );
  return h(
    "div",
    { class: "note restart-failed", role: "alert" },
    h("p", {}, says),
    retry,
    h("details", { class: "restart-details" }, h("summary", {}, "Details"), h("p", {}, r.details)),
  );
}

async function tryAgain(p: Project) {
  try {
    const why = await call<string | null>("retry_kitchen_restart", { id: p.id });
    if (why) showNotice(why);
  } catch (e) {
    showNotice(plainWords(call, e));
  }
  await refreshProject(p.id);
}
