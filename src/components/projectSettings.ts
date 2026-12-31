// Project settings, opened from the project menu: where the project is and what it runs on, its jobs,
// audit log and who is Accountable; for an invited person, their place in it.
import { call, initBeads, state } from "../app";
import { controlContext, factsContext, withContext } from "../context";
import { button, h } from "../dom";
import { guestFacts } from "../guest";
import { conciergeName } from "../agentLogic";
import { beadsLabel, kitchenLabel, peopleOnly, type Project, type UiError } from "../logic";
import { environments } from "../registryLogic";
import { isGuestIn } from "../role";
import { copyButton } from "./copyButton";
import { openAudit, openJobs, openLinear } from "./dialogs";
import { projectAccountableHost } from "./projectAccountable";

export function projectSettings(p: Project): HTMLElement {
  return isGuestIn(p.id) ? guestFacts(p) : ownFacts(p);
}

/** This Mac's projects in the person's browser, while Yoke runs: Yoke's own page or Plow's. */
function localWeb(p: Project): HTMLElement {
  const status = h("span", { class: "error", role: "status" });
  const open = (plow: boolean) => button(plow ? "Open Plow" : "Open Yoke", () => {
    status.textContent = "";
    void call("open_local_web", { id: p.id, plow }).catch((e) => { status.textContent = ` ${(e as UiError).message}`; });
  }, plow ? "link local-web-plow" : "link local-web-yoke");
  return h("span", {}, open(false), " · ", open(true), status);
}

function ownFacts(p: Project): HTMLElement {
  const beads = state.beads.get(p.id);
  const linear = p.task_tracker === "linear";
  const postgres = p.task_tracker === "postgres";
  const label = linear ? "Linear" : postgres ? "Postgres" : `Beads · ${beadsLabel(p.folder, beads)}`;
  const canInit = !linear && !postgres && beads === false && !!p.folder;
  return withContext(
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Concierge"),
      h("dd", {}, peopleOnly(p, state.status.get(p.id)) ? "None yet" : `${conciergeName(p)}, ${kitchenLabel(p)}`),
      h("dt", {}, "Folder"),
      h("dd", {}, p.folder || "not known yet"),
      h("dt", {}, "Project ID"),
      h("dd", {}, h("code", { class: "project-id" }, p.id), " ", copyButton(() => p.id, "Copy the project ID")),
      h("dt", {}, "Environment"),
      h("dd", {}, environments[p.storage?.environment ?? "local"]),
      h("dt", {}, "Local web"),
      h("dd", {}, localWeb(p)),
      h("dt", {}, "Tasks"),
      h(
        "dd",
        {},
        label,
        canInit ? " · " : null,
        canInit ? withContext(button("Run bd init", () => initBeads(p), "link"), controlContext("Set up beads in this project's folder", p)) : null,
        linear ? " · " : null,
        linear ? button("Manage Linear", () => openLinear(p.id), "link") : null,
      ),
      h("dt", {}, "Jobs"),
      h("dd", {}, withContext(button("Set up jobs", () => openJobs(p.id), "link"), controlContext("Lead agents and their rules for this project", p))),
      h("dt", {}, "Audit log"),
      h("dd", {}, withContext(button("Open the audit log", () => openAudit(p.id), "link"), controlContext("Everything that happened in this project, and who answers for it", p))),
      h("dt", {}, "Accountable"),
      h("dd", {}, projectAccountableHost(p)),
    ),
    factsContext(p, label),
  );
}
