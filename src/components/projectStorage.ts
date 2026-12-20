import { environments, type Environment } from "../registryLogic";
import { button, h } from "../dom";

type Choice = [value: string, label: string];
function component(key: string, label: string, choices: Choice[]) {
  const select = h("select", { name: key, "aria-label": label },
    ...choices.map(([value, title]) => h("option", { value }, title)));
  return { select, row: h("label", {}, label, select) };
}

function field(name: string, label: string, placeholder: string, secret = false) {
  const input = h("input", {
    name, placeholder, type: secret ? "password" : "text",
    autocomplete: "off", autocapitalize: "none", spellcheck: "false",
  });
  return { input, row: h("label", {}, label, input) };
}

export type StorageRequest = {
  environment?: Environment;
  tasks: string; memories: string; chat: string;
  credentials: Record<string, string>;
};

/** One instance per form. Credentials never enter app state, localStorage or the clipboard. */
export function projectStorage() {
  const beads: Choice = ["beads", "Local · Beads"];
  const pg: Choice = ["postgres", "Postgres"];
  const environment = component("environment", "Environment", Object.entries(environments));
  const tasks = component("tasks", "Tasks", [beads, pg, ["linear", "Service · Linear"]]);
  const memories = component("memories", "Saved memories", [beads, ["markdown", "Local · Markdown"], pg, ["memorycloud", "Service · Memory Stack"], ["memorystack", "Self-hosted · MemoryStack API"]]);
  const chat = component("chat", "Chat log", [["jsonl", "Local · JSONL"], pg, ["webdav", "Service · WebDAV"]]);
  const database = field("database", "Postgres connection URL", "postgresql://user:password@host/database", true);
  const team = field("team", "Linear team key", "ENG");
  const linear = field("linear", "Linear personal API key", "API key", true);
  const cloudKey = field("memorycloud", "Memory Stack API key", "Settings → API Keys", true);
  const endpoint = field("endpoint", "Trusted MemoryStack API address", "HTTPS address ending in /api/v1");
  const memorystack = field("memorystack", "MemoryStack API key", "API key", true);
  const folder = field("archive", "Private WebDAV folder", "Private HTTPS folder URL");
  const user = field("username", "WebDAV username", "Username");
  const password = field("password", "WebDAV app password", "App password", true);
  const note = (text: string) => h("p", { class: "note" }, text);
  const pgParts = () => [tasks, memories, chat].filter(c => c.select.value === "postgres").map(c => c.select.name);
  const instructions = h("textarea", { readonly: "", rows: "5", "aria-label": "Instructions for your agent" });
  instructions.hidden = true;
  const copy = button("Copy Postgres setup for my agent", async () => {
    const text = `Set up PostgreSQL for my Yoke project's ${pgParts().join(", ")}. Use a dedicated database and non-superuser login with CONNECT and permission to create and use the yoke schema and its tables. Require a trusted TLS certificate for a remote server. Yoke creates the tables on first connection. Put the percent-encoded postgresql://user:password@host:port/database URL in my password manager and tell me where to find it. Never paste credentials into chat, logs or the repo. Ask before provisioning a paid resource.`;
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Setup instructions copied";
    } catch {
      instructions.value = text;
      instructions.hidden = false;
      instructions.select();
    }
  }, "link");
  const group = (...rows: HTMLElement[]) => h("div", { class: "storage-options" }, ...rows);
  const postgres = group(database.row, copy, instructions, note("One database for the selected components. Yoke creates tables in the yoke schema."));
  const issues = group(team.row, linear.row, note("The Board uses this team’s issues. Changes are visible in Linear."));
  const cloud = group(cloudKey.row, note("Saves new memories to a dedicated project at memory-stack.com."));
  const memory = group(endpoint.row, memorystack.row, note("Only saved memories go to this server. Use a deployment you trust."));
  const archive = group(folder.row, user.row, password.row);
  const log = note("The full log, including images and agent messages, also stays on this Mac for delivery and recovery.");
  const remote = note("Yoke stores credentials in this Mac’s Keychain. Only selected components go to their providers.");
  const element = h("fieldset", { class: "project-storage" },
    h("legend", {}, "Project storage"), environment.row,
    h("div", { class: "storage-components" }, tasks.row, memories.row, chat.row),
    postgres, issues, memory, cloud, archive, log, remote);
  function refresh() {
    postgres.hidden = !pgParts().length;
    issues.hidden = tasks.select.value !== "linear";
    cloud.hidden = memories.select.value !== "memorycloud";
    memory.hidden = memories.select.value !== "memorystack";
    archive.hidden = chat.select.value !== "webdav";
    log.hidden = chat.select.value === "jsonl";
    remote.hidden = postgres.hidden && issues.hidden && memory.hidden && cloud.hidden && archive.hidden;
    instructions.hidden = true;
    copy.textContent = "Copy Postgres setup for my agent";
  }
  element.addEventListener("change", refresh);
  for (const c of [tasks, memories, chat]) c.select.onchange = refresh;
  refresh();
  function value(): StorageRequest {
    const credentials: Record<string, string> = {};
    for (const input of element.querySelectorAll<HTMLInputElement>(".storage-options:not([hidden]) input")) {
      credentials[input.name] = input.type === "password" ? input.value : input.value.trim();
    }
    return { ...(environment.select.value === "local" ? {} : {environment:environment.select.value as Environment}), tasks: tasks.select.value, memories: memories.select.value, chat: chat.select.value, credentials };
  }
  function error() {
    const c = value().credentials;
    if (!postgres.hidden && !c.database?.trim()) return "Enter a Postgres connection URL.";
    if (!issues.hidden && (!c.linear?.trim() || !c.team)) return "Enter your Linear team key and API key.";
    if (!cloud.hidden && !c.memorycloud?.trim()) return "Enter your Memory Stack API key.";
    if (!memory.hidden && (!c.memorystack?.trim() || !c.endpoint?.startsWith("https://"))) return "Enter your MemoryStack HTTPS address and API key.";
    if (!archive.hidden && (!c.archive?.startsWith("https://") || !c.username || !c.password)) return "Enter a private WebDAV HTTPS folder, username and app password.";
    return null;
  }
  return { element, value, error };
}
