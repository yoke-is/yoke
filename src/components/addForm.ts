import { projectStorage } from "./projectStorage";
import { open } from "@tauri-apps/plugin-dialog";
import { addProject, call, setMode } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, plainSentence, validateNewProject } from "../logic";
import { askedFolder } from "../askedFolder";

export function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or an SSH address" });
  const storage = projectStorage();
  const swarmInfo = h(
    "p",
    { class: "muted" },
    "It gets a new folder in ~/Projects on this Mac, its own swarm and chat thread.",
  );
  // Said before macOS's own prompt, which comes once agents start in the folder.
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
    swarmInfo.textContent = "Leave Folder empty on this Mac for a new one in ~/Projects. It gets its own swarm and chat thread.";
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
      storage.element,
      errors,
      h(
        "div",
        { class: "actions" },
        submit,
        cancel,
      ),
    ),
    controlContext("Form for adding a project: its name, which gets a new folder in ~/Projects, or an existing folder on this or another Mac; its own swarm is prepared automatically"),
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = {
      name: name.value,
      folder: folder.value,
      host: host.value.trim() || "local",
      kitchen: "",
      storage: storage.value(),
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
