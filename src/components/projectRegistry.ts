import { call, loadProjects, type GuestView } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { agentContext, compareRegistry, registryRows, environments, type Registry } from "../registryLogic";
import { callOwner, isGuestIn, shutOut } from "../role";
import { closeX } from "./closeX";
import "./projectRegistry.css";

interface HostView {
  registry: Registry;
  room: string | null;
  online: boolean;
  supported: boolean;
  previous: string[] | null;
}

export function openRegistry(project: Project) {
  const id = project.id;
  const guest = isGuestIn(id);
  const dialog = h("dialog", { class: "project-registry", "aria-labelledby": "registry-title" });
  const body = h("div", {}, "Reading project details…");
  const notice = h("p", { role: "status" });
  dialog.append(closeX(() => dialog.close()), h("h2", { id: "registry-title" }, "Project registry"),
    h("strong", {}, project.name), body, notice);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();

  function show(r: Registry, room: string | null, status: string, host?: HostView) {
    const copy = button("Copy for an agent", async () => {
      const text = agentContext(r, room);
      try {
        await navigator.clipboard.writeText(text);
        notice.textContent = "Project details copied.";
      } catch {
        const fallback = h("textarea", { readonly: "", "aria-label": "Project details" });
        fallback.value = text;
        notice.replaceChildren(fallback);
        fallback.select();
      }
    });
    const actions = h("div", { class: "registry-actions" }, copy);
    body.replaceChildren(h("p", {}, status),
      h("dl", {}, ...registryRows(r, room).flatMap(([key, value]) => [h("dt", {}, key), h("dd", {}, value)])),
      actions);
    if (room) {
      const pasted = h("textarea", { rows: "3", placeholder: "Paste a teammate’s copied project details", "aria-label": "Teammate’s project details" });
      const result = h("p", { role: "status" });
      pasted.oninput = () => { result.textContent = pasted.value ? callOwner(compareRegistry(r, room, pasted.value), id) : ""; };
      const compare = h("details", {}, h("summary", {}, "Compare with a teammate"), pasted, result);
      body.append(compare);
    }
    if (!host) return;
    const category = h("select", { "aria-label": "Environment" }, ...Object.entries(environments).map(([value,label]) => h("option", { value }, label)));
    category.value = r.storage.environment ?? "local";
    const apply = button("Save environment", async () => {
      category.disabled = apply.disabled = true;
      try {
        await call("set_environment", { id, environment:category.value });
        await loadProjects();
        await read();
        notice.textContent = "Environment saved. Storage is unchanged.";
      } catch (e) {
        notice.textContent = (e as UiError).message;
      } finally {
        category.disabled = apply.disabled = false;
      }
    }, "primary");
    const web = (plow: boolean) => button(plow ? "Open Plow" : "Open Yoke", () => {
      void call("open_local_web", {id, plow}).catch(e => { notice.textContent = (e as UiError).message; });
    });
    body.append(
      h("div", {class:"registry-actions"}, category, apply),
      h("p", {}, "Each environment can use local or cloud storage. Changing the label leaves the data in place."),
      h("div", {class:"registry-actions"}, h("strong", {}, "Local web"), web(false), web(true)),
    );
    const input = h("textarea", { rows: "4", placeholder: "owner/repo", "aria-label": "GitHub repositories", spellcheck: "false", autocapitalize: "none" });
    input.value = r.repositories.join("\n");
    const save = async (repositories: string[]) => {
      saveButton.disabled = undo.disabled = true;
      try {
        const view = await call<HostView>("project_registry", { id, edit: { revision: r.revision, repositories } });
        showHost(view);
        notice.textContent = "Saved on this Mac.";
      } catch (e) {
        notice.textContent = (e as UiError).message || "Couldn’t save repositories. Reopen the registry and try again.";
      } finally {
        saveButton.disabled = undo.disabled = false;
      }
    };
    const saveButton = button("Save repositories", () => void save(input.value.split("\n")), "primary");
    const undo = button("Undo last change", () => { if (host.previous) void save(host.previous); });
    const editor = h("div", {}, h("p", {}, "Enter one owner/repo per line. When shared, all project members and the swarm can see this list."),
      input, h("div", { class: "registry-actions" }, saveButton, host.previous ? undo : null));
    editor.hidden = true;
    actions.append(button("Edit repositories", () => {
      editor.hidden = !editor.hidden;
      if (!editor.hidden) input.focus();
    }));
    body.append(editor);
  }

  function showHost(v: HostView) {
    const status = !v.room ? "Use Invite people to share this project."
      : !v.online ? "Room offline. Changes stay on this Mac until it reconnects."
      : !v.supported ? "This server doesn’t support the registry yet."
      : "Room connected. Yoke shares changes with members on the next sync.";
    show(v.registry, v.room, status, v);
  }

  async function read() {
    if (!guest) return showHost(await call<HostView>("project_registry", { id }));
    const v = await call<GuestView | null>("guest_view");
    if (!v || v.room !== id || shutOut(v) || v.other_account || v.not_let_in || !v.admitted) {
      body.textContent = "Join the project and wait for admission to see its registry.";
    } else if (!v.registry) {
      body.textContent = "No registry received yet. Check that the host and server support project registries.";
    } else {
      show(v.registry, v.room, !v.connected ? "Offline. Showing the last registry received."
        : !v.host_online ? callOwner("Connected to the room. Showing the last registry received from the host.", id)
        : callOwner("Connected to the room. The host is online.", id));
    }
  }
  void read().catch(() => { body.textContent = "Couldn’t read this registry. Reopen it to try again."; });
}
