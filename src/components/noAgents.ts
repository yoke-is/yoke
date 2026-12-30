import { button, h } from "../dom";
import type { Project } from "../logic";
import { startSetup } from "../setup";
import { openDialog } from "./dialogs";
import { listedOwnerAgents } from "./ownerAgents";

/** What a project without agents of its own says in their place, and its two ways to get some. Only
 *  an Admin can bring theirs, so Share opens on that role. */
export function noAgentsYet(p: Project, leave: () => void = () => {}): HTMLElement {
  const own = button("Bring your own agents", () => (leave(), void startSetup()), "link");
  if (listedOwnerAgents(p).length) return h("div", { class: "no-agents" }, h("p", {}, "None of this project's agents run on this Mac. Admins brought theirs."), h("div", { class: "actions" }, own));
  return h(
    "div",
    { class: "no-agents" },
    h("p", {}, "No agents here yet. You don't need any to use this project. Someone you invite as an Admin can bring theirs."),
    h("div", { class: "actions" }, button("Invite someone with agents", () => openDialog("invite", p.id, undefined, undefined, "owner"), "btn"), own),
  );
}

/** The same for an invited person: `add` is an Admin's way to bring their own, null for anyone else. */
export function noAgentsForGuest(add: (() => void) | null): HTMLElement {
  return h(
    "div",
    { class: "no-agents" },
    h("p", {}, `No agents here yet.${add ? " You can bring yours." : ""}`),
    add ? h("div", { class: "actions" }, button("Add your agents", add, "btn")) : null,
  );
}
