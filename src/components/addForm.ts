import { projectStorage } from "./projectStorage";
import { open } from "@tauri-apps/plugin-dialog";
import { addProject, call, setMode } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, plainSentence, validateNewProject } from "../logic";

export function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or ssh host" });
  const storage = projectStorage();
  const swarmInfo = h(
    "p",
    { class: "muted" },
    "This project gets its own swarm and chat thread.",
  );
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
    form.setAttribute("aria-busy", String(on));
  };

  const pick = withContext(
    button("Choose…", async () => {
      const dir = await open({ directory: true, multiple: false });
      if (typeof dir === "string") {
        folder.value = dir;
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

  const form = withContext(
    h(
      "form",
      { class: "add-form" },
      h("label", {}, "Name", name),
      h("label", {}, "Host", host),
      h("label", {}, "Folder", h("span", { class: "row" }, folder, pick)),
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
    controlContext("Form for adding a project: name, Mac and folder; its own swarm is prepared automatically"),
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
