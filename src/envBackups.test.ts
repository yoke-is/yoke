// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "./logic";

const local: Project = { id: "P1", name: "Web app", folder: "/x/web", kitchen: { host: "local", name: "chef" } } as Project;
const remote: Project = { id: "P2", name: "Box", folder: "/srv/box", kitchen: { host: "box", name: "chef" } } as Project;
const app = { state: { role: "host", projects: [local, remote] as Project[] } };
vi.mock("./app", () => app);

const { envBackupsSection } = await import("./envBackups");

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

let backedUp = false;
let listFails = false;
const calls: [string, unknown][] = [];
const call = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
  calls.push([cmd, args]);
  if (cmd === "env_list") {
    if (listFails) throw { kind: "failed", message: "1Password didn't answer in time" };
    return {
      git: "repo",
      rows: [
        { path: ".env", state: backedUp ? "backed_up" : "never_backed_up", ignored: true, updated_at: null },
        { path: "web/.env", state: "tracked_by_git", ignored: false, updated_at: null },
        { path: "api/.env", state: "changed", ignored: true, updated_at: null },
      ],
    };
  }
  if (cmd === "env_backup") {
    const path = (args!.paths as string[])[0];
    if (path === ".env") backedUp = true;
    return [{ path, outcome: { kind: "created", item: path === ".env" ? "NEW1" : "NEW2", version: 2 } }];
  }
  if (cmd === "env_undo_backup") {
    backedUp = false;
    return null;
  }
  throw new Error(cmd);
});

const button = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((x) => x.textContent === label || x.getAttribute("aria-label") === label);

describe("Settings > 1Password > projects' .env files", () => {
  beforeEach(() => {
    backedUp = false;
    listFails = false;
    calls.length = 0;
  });

  it("asks nothing of a remote project and says where to back it up", () => {
    const el = envBackupsSection(call as never);
    expect(el.textContent).toContain("Back up from the Mac that runs this project.");
    expect(calls).toEqual([]);
  });

  it("checks a project on request, backs up a file, and offers Back up only where it can", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    expect(calls).toEqual([["env_list", { id: "P1" }]]);
    const rows = [...el.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows).toEqual([".env Never backed up. Back up", "web/.env Tracked by git: not backed up.", "api/.env Changed since the last backup. Back up"]);
    expect(button(el, "Back up web/.env")).toBeUndefined();

    button(el, "Back up .env")!.click();
    await flush();
    expect(calls).toContainEqual(["env_backup", { id: "P1", paths: [".env"] }]);
    expect(calls.at(-1)).toEqual(["env_list", { id: "P1" }]);
    expect(el.textContent).toContain("Backed up .env.");
    expect(el.querySelector('li[data-path=".env"]')!.textContent).toBe(".env Backed up.");
  });

  it("undoes a first backup only after a confirm naming it, and Cancel sends nothing", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Back up .env")!.click();
    await flush();
    button(el, "Undo the backup of .env")!.click();
    expect(el.textContent).toContain("Archive the backup of .env in 1Password?");
    button(el, "Cancel")!.click();
    expect(calls.some(([c]) => c === "env_undo_backup")).toBe(false);

    button(el, "Undo the backup of .env")!.click();
    button(el, "Archive the backup of .env")!.click();
    await flush();
    expect(calls).toContainEqual(["env_undo_backup", { id: "P1", path: ".env", item: "NEW1", version: 2 }]);
    expect(el.textContent).toContain("Archived the backup of .env in 1Password.");
    expect(el.querySelector('li[data-path=".env"]')!.textContent).toContain("Never backed up");
  });

  it("keeps an earlier backup's Undo after another backup, and spends an Undo once tried", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Back up .env")!.click();
    await flush();
    button(el, "Back up api/.env")!.click();
    await flush();
    expect(button(el, "Undo the backup of .env")).toBeDefined();
    expect(button(el, "Undo the backup of api/.env")).toBeDefined();
    button(el, "Undo the backup of .env")!.click();
    button(el, "Archive the backup of .env")!.click();
    await flush();
    expect(button(el, "Undo the backup of .env")).toBeUndefined();
    expect(button(el, "Undo the backup of api/.env")).toBeDefined();
  });

  it("says why a check failed and keeps Check offered", async () => {
    listFails = true;
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    expect(el.textContent).toContain("1Password didn't answer in time");
    expect(button(el, "Check .env files")!.disabled).toBe(false);
  });
});
