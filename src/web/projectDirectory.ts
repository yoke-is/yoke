import { ArrowLeft, FolderGit2, Plus, Server } from "lucide";
import { closeX } from "../components/closeX";
import { confirmDialog } from "../components/confirmDialog";
import { icon } from "../components/icons";
import { button, h, type Child } from "../dom";
import { environments, type Environment } from "../registryLogic";
import { readPlan } from "../serverProjectPlan";
import type { ProjectDetails, ProjectDirectory, ProjectLink, ProjectPlan } from "../serverProjects";
import { directoryError, planOf, registryDefaults, type ProjectApi } from "./projectDirectoryLogic";
import "./projectDirectory.css";

const note = (text: string) => h("p", { class: "sd-note" }, text);
const row = (...children: Child[]) => h("div", { class: "sd-row" }, ...children);
const label = (title: string, field: HTMLElement) => h("label", {}, title, field);
const input = (name: string, placeholder = "", value = "") => h("input", { name, placeholder, value, spellcheck: "false", autocapitalize: "none" });
const select = (name: string, options: Record<string, string>) => h("select", { name },
  ...Object.entries(options).map(([value, text]) => h("option", { value }, text)));
const submit = (text: string) => h("button", { type: "submit", class: "sd-primary" }, text);
const status = (s: ProjectLink["status"]) => h("span", { class: "sd-status " + s }, s === "invited" ? "Invited" : "Accepted");
const external = (url: string, text = url) => url.startsWith("https://")
  ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, text) : null;
const access = { none: "No consoles", view: "View only", type: "View and type" };

export function openProjectDirectory(api: ProjectApi) {
  if (document.querySelector("dialog.server-directory")) return;
  const dialog = h("dialog", { class: "server-directory", "aria-labelledby": "sd-title" });
  const title = h("h2", { id: "sd-title", tabindex: "-1" }, "Projects");
  const body = h("div", { class: "sd-body" });
  const message = h("div", { role: "status" });
  const back = button([icon(ArrowLeft), "All projects"], () => run(list), "sd-back");
  back.hidden = true;
  dialog.append(closeX(() => dialog.close()), h("header", {}, icon(Server), "Yoke Server", back), title, body, message);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();

  function show(heading: string, contents: Child[], home = false) {
    back.hidden = home;
    title.textContent = heading;
    body.replaceChildren(h("div", { class: "sd-page" }, ...contents));
    message.replaceChildren();
    dialog.scrollTop = 0;
    title.focus({ preventScroll: true });
  }

  async function run(action: () => Promise<void>) {
    if (body.inert || !dialog.open) return;
    body.inert = back.disabled = true;
    message.textContent = "Working…";
    try { await action(); }
    catch (e) { message.textContent = directoryError(e); }
    finally { body.inert = back.disabled = false; }
  }

  function remove(text: string, detail: string, path: string, after: () => Promise<void>) {
    const b = button(text, () => confirmDialog({ title: text + "?", detail, from: b, yes: text,
      act: () => run(async () => { await api("DELETE", path); await after(); }) }), "sd-remove");
    return b;
  }

  async function list() {
    const { user, projects } = await api<ProjectDirectory>("GET", "");
    show("Projects", [
      row(h("span", { class: "sd-grow" }, user.email), button("Refresh", () => run(list), "sd-refresh"),
        button([icon(Plus), "Add project"], () => edit(), "sd-primary")),
      !projects.length && note("Your projects and invitations will appear here."),
      ...projects.map(p => {
        const path = "/" + p.id;
        return row(icon(FolderGit2, 20), h("div", { class: "sd-grow" }, h("strong", {}, p.name),
          note(environments[p.environment] + " · " + (p.role === "owner" ? "Owner" : p.owner_email))),
        status(p.status),
        p.status === "invited"
          ? row(remove("Decline", "You’ll need a new invitation to join " + p.name + ".", path + "/members/" + p.membership, list),
            button("Accept", () => run(async () => { await api("POST", path + "/accept/" + p.membership); await list(); }), "sd-primary"))
          : button("Open project", () => run(() => read(p.id, p.membership)), "sd-open"));
      }),
      note("Membership gives access to project details. Repositories, Linear, Plow and workers each check their own access."),
    ], true);
  }

  async function read(id: string, membership?: string) {
    details(await api<ProjectDetails>("GET", "/" + id), membership);
  }

  function details(p: ProjectDetails, membership?: string) {
    const path = "/" + p.id;
    const refresh = () => read(p.id, membership);
    const owner = p.role === "owner";
    const repo = (name: string) => external("https://github.com/" + name, name);
    const fields: [string, Child][] = [
      ["Base repository", repo(p.base_repo)],
      ...p.additional_repos.map((r): [string, Child] => ["Additional repo", repo(r)]),
      ["Beads repository", h("span", {}, repo(p.effective_beads_repo), p.beads_repo ? null : " (base)")],
      ["Task sync", p.linear_url ? external(p.linear_url) : "GitHub commits"],
      ["Plow server", p.plow_server ? external(p.plow_server) : "Not configured"],
      ["Server project ID", p.id],
    ];
    if (p.local_id) fields.push(["Mac project ID", p.local_id]);
    const email = input("email", "Email address");
    email.type = "email";
    email.required = true;
    const scope = select("access", access);
    const invite = h("form", { class: "sd-invite" }, label("Email address", email), label("Console details", scope), submit("Invite"));
    invite.onsubmit = e => {
      e.preventDefault();
      void run(async () => {
        await api("POST", path + "/members", { email: email.value.trim(), console_access: scope.value });
        await refresh();
      });
    };
    show(p.name, [
      row(h("span", { class: "sd-grow" }, environments[p.environment] + (owner ? " · Owner" : " · Member")),
        button("Refresh", () => run(refresh), "sd-refresh"),
        owner && button("Edit project", () => edit(p), "sd-edit")),
      h("dl", {}, ...fields.flatMap(([key, value]) => [h("dt", {}, key), h("dd", {}, value)])),
      owner && h("section", {}, h("h3", {}, "People"),
        note("Invitations appear in Yoke Server for the verified email address. No email is sent."),
        ...(p.members ?? []).map(m => row(h("div", { class: "sd-grow" }, m.email, note(access[m.console_access])),
          status(m.status), remove(m.status === "invited" ? "Revoke" : "Remove", "End directory access for " + m.email + "?", path + "/members/" + m.membership, refresh))),
        invite),
      h("section", {}, h("h3", {}, "Agent consoles"),
        !p.consoles.length && note("No worker addresses available to you."),
        ...p.consoles.map(c => h("details", {}, h("summary", {}, c.agent + " · " + (c.type ? access.type : access.view)),
          note("Worker authorization required. Expires at " + new Date(c.expires).toLocaleTimeString() + "."),
          h("code", {}, "View  " + c.view), c.type && h("code", {}, "Type  " + c.type)))),
      owner ? remove("Delete project", "Remove " + p.name + " and its memberships from Yoke Server. Local files and connected services stay in place.", path, list)
        : membership && remove("Leave project", "You’ll need a new invitation to join " + p.name + ".", path + "/members/" + membership, list),
    ]);
  }

  function edit(p?: ProjectDetails) {
    const name = input("name", "Project name", p?.name);
    name.required = true;
    name.maxLength = 100;
    const environment = select("environment", environments);
    environment.value = p?.environment ?? "local";
    const local = input("local", "Optional", p?.local_id ?? "");
    const base = input("base", "owner/repo", p?.base_repo);
    base.required = true;
    const other = h("textarea", { name: "additional", rows: "2", placeholder: "One owner/repo per line", spellcheck: "false" });
    other.value = p?.additional_repos.join("\n") ?? "";
    const beads = input("beads", "Use base repository", p?.beads_repo ?? "");
    const sync = select("sync", { github: "GitHub commits", linear: "Linear" });
    const linear = input("linear", "Linear project or team URL", p?.linear_url ?? "");
    const linearLabel = label("Linear link", linear);
    function toggle() {
      linearLabel.hidden = sync.value !== "linear";
      linear.required = !linearLabel.hidden;
    }
    sync.value = p?.sync ?? "github";
    sync.onchange = toggle;
    toggle();
    const plow = input("plow", "HTTPS server address (optional)", p?.plow_server ?? "");
    const paste = h("textarea", { name: "registry", rows: "3", "aria-label": "Copied Mac registry", spellcheck: "false" });
    const copy = h("details", {}, h("summary", {}, "Import from Yoke for Mac"),
      note("In Project registry, choose Copy for an agent. Paste here to fill the project ID, repositories, environment and sync choice."),
      paste, button("Use details", () => {
        const result = registryDefaults(paste.value);
        if (!result) { message.textContent = "Paste the complete project registry from Yoke."; return; }
        local.value = result.local_id;
        environment.value = result.environment;
        base.value = result.base_repo;
        other.value = result.additional_repos.join("\n");
        sync.value = result.sync;
        toggle();
        paste.value = "";
        copy.open = false;
        message.textContent = "Check the base repository and service links before saving.";
      }, "sd-import"));
    const form = h("form", { class: "sd-plan" },
      !p && copy,
      h("div", { class: "sd-pair" }, label("Project name", name), label("Environment", environment)),
      label("Mac project ID", local),
      h("div", { class: "sd-pair" }, label("Base repository", base), label("Beads repository", beads)),
      label("Additional repositories", other),
      label("Beads sync", sync), linearLabel, label("Plow server for chat", plow),
      note("Members can see these settings. Use links without credentials. Keep code, Beads and service keys on your computers."),
      row(button("Cancel", () => p ? details(p) : run(list), "sd-cancel"), submit("Save project")));
    form.onsubmit = e => {
      e.preventDefault();
      const plan: ProjectPlan = {
        name: name.value.trim(), environment: environment.value as Environment, local_id: local.value.trim() || null,
        base_repo: base.value.trim(), additional_repos: other.value.split("\n").map(r => r.trim()).filter(Boolean),
        beads_repo: beads.value.trim() || null, sync: sync.value === "linear" ? "linear" : "github",
        linear_url: sync.value === "linear" ? linear.value.trim() : null, plow_server: plow.value.trim() || null,
      };
      if (!readPlan(plan)) {
        message.textContent = directoryError("invalid_plan");
        return;
      }
      void run(async () => {
        const saved = p ? await api<ProjectDetails>("PUT", "/" + p.id, { ...plan, revision: p.revision })
          : await api<ProjectDetails>("POST", "", plan);
        details(saved);
        message.replaceChildren("Project saved. ");
        if (p) message.append(button("Undo", () => run(async () => {
          details(await api<ProjectDetails>("PUT", "/" + p.id, { ...planOf(p), revision: saved.revision }));
        }), "sd-undo"));
      });
    };
    show(p ? "Edit project" : "Add project", [form]);
    name.focus();
  }

  void run(list);
}
