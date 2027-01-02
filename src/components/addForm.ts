import { projectStorage } from "./projectStorage";
import { open } from "@tauri-apps/plugin-dialog";
import { addProject, call, setMode } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, plainSentence, validateNewProject } from "../logic";
import { needsAgentTools, type Step } from "../setup";
import { askedFolder } from "../askedFolder";

/** The Add project form; `without` starts it on a project without agents. */
export function addForm(without = false): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or an SSH address" });
  const storage = projectStorage();
  const swarmInfo = h("p", { class: "muted" }, "It gets a new folder in ~/Projects on this Mac.");
  const alone = h("input", { type: "checkbox", name: "withoutAgents" });
  alone.checked = without;
  /** This Mac can't run agents yet, so there is nothing to choose. */
  let cant = false;
  const aloneNote = h("p", { class: "muted" });
  const choice = h("div", { class: "add-without-agents" }, h("label", { class: "check" }, alone, "Make it without agents"), aloneNote);
  const say = () => {
    choice.hidden = isRemote(host.value);
    aloneNote.textContent = cant ? "This Mac isn't set up for agents. Invite an Admin who brings theirs, or set up your own later."
      : alone.checked ? "None start until you ask. Invite an Admin who brings theirs, or start your own later." : "A Concierge, its lead agent, starts on this Mac.";
  };
  alone.addEventListener("change", say);
  void call<Step[] | null>("setup_status").then((steps) => {
    if (!needsAgentTools(steps ?? [])) return;
    cant = alone.checked = alone.disabled = true;
    say();
  }, () => { /* Unknown: the choice stays, and Rust checks again. */ });
  // Said before macOS's own prompt, which comes when Yoke or an agent first uses the folder.
  const macAsks = h("p", { class: "muted add-mac-asks", role: "status" });
  const showMacAsks = () => {
    const asked = isRemote(host.value) ? null : askedFolder(folder.value);
    macAsks.textContent = asked ? `This folder is in ${asked}, so macOS may ask to let Yoke or its agents use your ${asked} folder. They need it to work on this project.` : "";
  };
  folder.addEventListener("input", showMacAsks);
  host.addEventListener("input", showMacAsks);
  const errors = h("ul", { class: "errors" });
  const submit = h("button", { type: "submit", class: "btn primary" }, "Add project");
  const cancel = button("Cancel", () => setMode({ kind: "view" }), "btn");
  // Preparing the swarm can take a while and can't be stopped: show it, keep the form as it was
  // sent, and don't add the same project twice.
  const busy = (on: boolean) => {
    storage.element.disabled = submit.disabled = cancel.disabled = on;
    submit.textContent = on ? "Adding…" : "Add project";
    for (const field of [name, folder, host]) field.readOnly = on;
    pick.disabled = on || isRemote(host.value);
    useExisting.disabled = on;
    alone.disabled = on || cant;
    form.setAttribute("aria-busy", String(on));
  };

  const pick = withContext(
    button("Choose…", async () => {
      const dir = await open({ directory: true, multiple: false });
      if (typeof dir === "string") {
        folder.value = dir;
        showMacAsks();
        if (!name.value) name.value = dir.split("/").filter(Boolean).pop() ?? "";
      }
    }),
    controlContext("Pick the new project's folder"),
  );

  const refreshHostField = () => {
    const remote = isRemote(host.value);
    pick.disabled = remote;
    say();
  };
  host.addEventListener("input", refreshHostField);
  refreshHostField();

  // A new project needs only its name; an existing folder or another Mac sits behind this.
  const existing = h(
    "div",
    { class: "add-existing", hidden: "" },
    h("label", {}, "Mac", host),
    h("label", {}, "Folder", h("span", { class: "row" }, folder, pick)),
    macAsks,
  );
  const useExisting = button("Use an existing folder or another Mac…", () => {
    existing.hidden = false;
    useExisting.hidden = true;
    swarmInfo.textContent = "Leave Folder empty on this Mac for a new one in ~/Projects.";
    folder.focus();
  }, "link add-existing-toggle");

  const form = withContext(
    h(
      "form",
      { class: "add-form" },
      h("label", {}, "Name", name),
      existing,
      useExisting,
      swarmInfo,
      choice,
      storage.element,
      errors,
      h(
        "div",
        { class: "actions" },
        submit,
        cancel,
      ),
    ),
    controlContext("Form for adding a project: its name, which gets a new folder in ~/Projects, or an existing folder on this or another Mac; its own swarm is prepared unless it is made without agents"),
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = {
      name: name.value,
      folder: folder.value,
      host: host.value.trim() || "local",
      kitchen: "",
      storage: storage.value(),
      ...(alone.checked && !isRemote(host.value) ? { withoutAgents: true } : {}),
    };
    const errs = validateNewProject(f);
    const issue = storage.error();
    if (issue) errs.push(issue);
    errors.replaceChildren(...errs.map((e) => h("li", {}, e)));
    if (errs.length || submit.disabled) return;
    busy(true);
    const err = await addProject(f, () => form.isConnected);
    busy(false);
    if (!err) return;
    // A Mac nobody has confirmed: the steps name the command to run, which only the error knows.
    const steps = /If it is, connect once in Terminal .*? then try again\./.exec(err.message)?.[0];
    const words = plainSentence(call, err, { from: "that Mac", failed: "Yoke couldn't set it up.", ...(steps ? { unconfirmed: steps } : {}) });
    errors.replaceChildren(h("li", {}, words));
  });
  return form;
}
