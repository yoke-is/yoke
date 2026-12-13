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
/** `env_undo_restore` answers that the file changed since. */
let undoRestoreFails = false;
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
        { path: "new/.env", state: "only_in_vault", ignored: null, updated_at: null },
      ],
    };
  }
  if (cmd === "env_backup") {
    const path = (args!.paths as string[])[0];
    if (path === ".env") backedUp = true;
    return [{ path, outcome: { kind: "created", item: path === ".env" ? "NEW1" : "NEW2", version: 2 } }];
  }
  if (cmd === "env_restore") {
    const path = (args!.paths as string[])[0];
    return [{ path, outcome: { kind: "restored", sha256: "H", replaced: path !== "new/.env", excluded: path === "new/.env" ? ["/new/.env"] : [] } }];
  }
  if (cmd === "env_undo_restore") {
    if (undoRestoreFails) throw { kind: "invalid", message: "api/.env changed since the restore, so both files stay as they are" };
    return null;
  }
  if (cmd === "env_delete_replaced") return null;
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
    undoRestoreFails = false;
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
    expect(rows).toEqual([".env Never backed up. Back up", "web/.env Tracked by git: not backed up.", "api/.env Changed since the last backup. Back up Restore", "new/.env Only in 1Password. Restore"]);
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

  it("after a vault change, drops the rows and the old vault's Undo but keeps this Mac's", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Back up .env")!.click();
    await flush();
    button(el, "Restore new/.env")!.click();
    await flush();
    button(el, "Undo the backup of .env")!.click();
    el.vaultChanged("Private");
    expect(el.querySelector("li")).toBeNull();
    expect(button(el, "Check .env files")).toBeDefined();
    expect(el.textContent).toContain("Backups go to another vault now. The notes below were about Private.");
    expect(el.textContent).not.toContain("Archive the backup of .env in 1Password?");
    expect(button(el, "Undo the backup of .env")).toBeUndefined();
    expect(button(el, "Undo the restore of new/.env")).toBeDefined();
  });

  it("names only the first vault when it changes twice with nothing done between", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Back up .env")!.click();
    await flush();
    el.vaultChanged("Private");
    el.vaultChanged("Backups");
    expect(el.textContent).toContain("The notes below were about Private.");
    expect(el.textContent).not.toContain("The notes below were about Backups.");
  });

  it("closes a restore's confirm on a vault change", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Restore api/.env")!.click();
    expect(el.textContent).toContain("Restore api/.env from 1Password over the file here?");
    el.vaultChanged("Private");
    expect(el.textContent).not.toContain("Restore api/.env from 1Password over the file here?");
  });

  it("drops a check that answers after a vault change", async () => {
    const el = envBackupsSection(call as never);
    let finish = () => {};
    call.mockImplementationOnce(async (cmd, args) => {
      calls.push([cmd, args]);
      await new Promise<void>((r) => (finish = r));
      return { git: "repo", rows: [{ path: ".env", state: "backed_up", ignored: true, updated_at: null }] };
    });
    button(el, "Check .env files")!.click();
    await flush();
    el.vaultChanged("Private");
    finish();
    await flush();
    expect(el.querySelector("li")).toBeNull();
    expect(button(el, "Check .env files")).toBeDefined();
  });

  it("gives a backup that finishes after a vault change no Undo, and reads the rows afresh", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    let finish = () => {};
    call.mockImplementationOnce(async (cmd, args) => {
      calls.push([cmd, args]);
      await new Promise<void>((r) => (finish = r));
      return [{ path: ".env", outcome: { kind: "created", item: "NEW1", version: 2 } }];
    });
    button(el, "Back up .env")!.click();
    await flush();
    el.vaultChanged("Private");
    finish();
    await flush();
    expect(el.textContent).toContain(".env");
    expect(button(el, "Undo the backup of .env")).toBeUndefined();
    expect(calls.filter(([c]) => c === "env_list")).toHaveLength(2);
  });

  it("restores a vault-only file at once, and Undo takes it and its rule out again", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Restore new/.env")!.click();
    await flush();
    expect(calls).toContainEqual(["env_restore", { id: "P1", paths: ["new/.env"], overwrite: false }]);
    expect(el.textContent).toContain("Restored new/.env from 1Password. Yoke added an ignore rule");
    button(el, "Undo the restore of new/.env")!.click();
    await flush();
    expect(calls).toContainEqual(["env_undo_restore", { id: "P1", path: "new/.env", sha256: "H", replaced: false, excluded: ["/new/.env"] }]);
    expect(el.textContent).toContain("Removed the restored new/.env.");
    expect(button(el, "Undo the restore of new/.env")).toBeUndefined();
  });

  it("asks before restoring over a file here, and Cancel restores nothing", async () => {
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Restore api/.env")!.click();
    expect(el.textContent).toContain("Restore api/.env from 1Password over the file here? The file here is kept as api/.env.yoke-replaced");
    button(el, "Cancel")!.click();
    expect(calls.some(([c]) => c === "env_restore")).toBe(false);
    button(el, "Restore api/.env")!.click();
    button(el, "Restore over api/.env")!.click();
    await flush();
    expect(calls).toContainEqual(["env_restore", { id: "P1", paths: ["api/.env"], overwrite: true }]);
    expect(el.textContent).toContain("The file it replaced is kept as api/.env.yoke-replaced.");
  });

  it("when a restored file was edited since, Undo leaves both and offers to delete the kept copy after asking", async () => {
    undoRestoreFails = true;
    const el = envBackupsSection(call as never);
    button(el, "Check .env files")!.click();
    await flush();
    button(el, "Restore api/.env")!.click();
    button(el, "Restore over api/.env")!.click();
    await flush();
    button(el, "Undo the restore of api/.env")!.click();
    await flush();
    expect(el.textContent).toContain("Left api/.env as it is: api/.env changed since the restore");
    button(el, "Delete api/.env.yoke-replaced")!.click();
    expect(el.textContent).toContain("deleting it can't be undone");
    expect(calls.some(([c]) => c === "env_delete_replaced")).toBe(false);
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Delete api/.env.yoke-replaced" && b.classList.contains("danger"))!.click();
    await flush();
    expect(calls).toContainEqual(["env_delete_replaced", { id: "P1", path: "api/.env" }]);
    expect(el.textContent).toContain("Deleted api/.env.yoke-replaced.");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Delete the replaced copy")).toBe(false);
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
