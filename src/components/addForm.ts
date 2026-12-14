import { open } from "@tauri-apps/plugin-dialog";
import { addProject, setMode } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, validateNewProject } from "../logic";

export function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or ssh host" });
  const swarmInfo = h(
    "p",
    { class: "muted" },
    "This project gets its own swarm: lead agent, agents, beads and thread.",
  );
  const errors = h("ul", { class: "errors" });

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
      errors,
      h(
        "div",
        { class: "actions" },
        h("button", { type: "submit", class: "btn primary" }, "Add project"),
        button("Cancel", () => setMode({ kind: "view" }), "btn"),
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
    };
    const errs = validateNewProject(f);
    errors.replaceChildren(...errs.map((e) => h("li", {}, e)));
    if (errs.length) return;
    const err = await addProject(f);
    if (err) errors.replaceChildren(h("li", {}, err.message));
  });
  return form;
}
