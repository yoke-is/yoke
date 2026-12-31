// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../logic";

const app = vi.hoisted(() => ({
  state: {
    role: "host", me: null, joined: [] as unknown[], projects: [] as unknown[], selected: "p", mode: { kind: "view" }, view: "chat",
    status: new Map(), beads: new Map<string, unknown>(),
  },
  call: vi.fn(async (): Promise<unknown> => null), render: vi.fn(), initBeads: vi.fn(), refreshProject: vi.fn(), showNotice: vi.fn(), setMode: vi.fn(), select: vi.fn(), selectedProject: () => app.state.projects[0],
}));
vi.mock("../app", () => app);

const { projectSettings } = await import("./projectSettings");
const { closeDialog, dialogOverlay, openJobs, openProjectSettings } = await import("./dialogs");

const project = (over: object = {}) => ({ id: "p", name: "Yoke", folder: "/y", chief: "AD", kitchen: { host: "local", name: "y" }, ...over }) as unknown as Project;
const row = (el: HTMLElement, name: string) => [...el.querySelectorAll("dt")].find((dt) => dt.textContent === name)?.nextElementSibling as HTMLElement | undefined;
const pressed = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!;

beforeEach(() => {
  app.state.joined = [];
  app.state.projects = [project()];
  app.state.beads.clear();
  app.call.mockClear();
  closeDialog();
});

it("has every row for the person's own project, one on another of their Macs too", () => {
  app.state.beads.set("p", true);
  const rows = ["Concierge", "Folder", "Project ID", "Environment", "Local web", "Tasks", "Jobs", "Audit log", "Accountable"];
  for (const kitchen of [{ host: "local", name: "y" }, { host: "me@studio", name: "y" }]) {
    expect([...projectSettings(project({ kitchen })).querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(rows);
  }
});

it("shows the project's ID with a copy button and opens Local web", () => {
  const el = projectSettings(project());
  expect(el.querySelector(".project-id")?.textContent).toBe("p");
  expect(el.querySelector('button.copy[aria-label="Copy the project ID"]')).not.toBeNull();
  pressed(el, "Open Plow").click();
  pressed(el, "Open Yoke").click();
  expect(app.call).toHaveBeenCalledWith("open_local_web", { id: "p", plow: true });
  expect(app.call).toHaveBeenCalledWith("open_local_web", { id: "p", plow: false });
});

it("shows the project's saved environment", () => {
  const environment = (storage?: object) => row(projectSettings(project({ storage })), "Environment")!.textContent;
  const providers = { tasks: "beads", memories: "beads", chat: "jsonl" };
  expect(environment({ ...providers, environment: "staging" })).toBe("Staging");
  expect(environment({ ...providers, environment: "prod" })).toBe("Prod");
  expect(environment()).toBe("Local (dev)");
});

it("offers to set up missing tasks, and says why they can't be checked", () => {
  app.state.beads.set("p", false);
  pressed(row(projectSettings(project()), "Tasks")!, "Run bd init").click();
  expect(app.initBeads).toHaveBeenCalledWith(expect.objectContaining({ id: "p" }));
  app.state.beads.set("p", { kind: "failed", message: "Permission refused" });
  expect(row(projectSettings(project()), "Tasks")!.textContent).toContain("can't check: Permission refused");
});

it("opens as a dialog, keeps its controls through a redraw and shows what changed", () => {
  app.state.beads.set("p", true);
  openProjectSettings("p");
  const dialog = dialogOverlay()!;
  expect(dialog.querySelector("[role=dialog]")!.getAttribute("aria-label")).toBe("Project settings for Yoke");
  const facts = dialog.querySelector(".facts");
  expect(dialogOverlay()!.querySelector(".facts")).toBe(facts);
  app.state.beads.set("p", false);
  expect(row(dialogOverlay()!, "Tasks")!.textContent).toContain("not set up");
});

it("opens at once from Yoke's own Settings, and over any other page", () => {
  for (const [from, after] of [["settings", "view"], ["inbox", "inbox"], ["people", "people"], ["add", "add"]]) {
    app.state.mode = { kind: from };
    openProjectSettings("p");
    expect([from, app.state.mode.kind]).toEqual([from, after]);
    expect(dialogOverlay(app.state.mode.kind === "settings"), from).not.toBeNull();
    closeDialog();
  }
  app.state.mode = { kind: "view" };
});

it("keeps why Local web didn't open through a redraw, until the next press or opening", async () => {
  const said = () => row(dialogOverlay()!, "Local web")!.querySelector("[role=status]")!.textContent;
  openProjectSettings("p");
  let refuse = (_: object) => {};
  app.call.mockImplementationOnce(() => new Promise((_, no) => { refuse = no; }));
  pressed(dialogOverlay()!, "Open Yoke").click();
  // A redraw that changes a row, before the answer and after it.
  app.state.beads.set("p", true);
  expect(said()).toBe("");
  refuse({ kind: "failed", message: "zqxv is busy" });
  await vi.waitFor(() => expect(said()).toBe(" zqxv is busy"));
  app.state.beads.set("p", false);
  expect(said()).toBe(" zqxv is busy");
  pressed(dialogOverlay()!, "Open Plow").click();
  expect(said()).toBe("");
  app.call.mockImplementationOnce(() => Promise.reject({ kind: "failed", message: "zqxv is busy" }));
  pressed(dialogOverlay()!, "Open Yoke").click();
  await vi.waitFor(() => expect(said()).toBe(" zqxv is busy"));
  closeDialog();
  openProjectSettings("p");
  expect(said()).toBe("");
});

it("opens for an invited person, with their own rows and none of the host's", () => {
  app.state.joined = [{ room: "p", role: "viewer", me: "u", members: [] }];
  openProjectSettings("p");
  const dialog = dialogOverlay()!;
  expect(row(dialog, "You")).toBeDefined();
  expect(["Folder", "Project ID", "Audit log", "Local web"].filter((name) => row(dialog, name))).toEqual([]);
});

it("gives focus back to what opened it after Jobs, opened from it, closes", () => {
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  openProjectSettings("p");
  const inside = document.body.appendChild(document.createElement("button"));
  inside.focus();
  openJobs("p");
  inside.remove();
  closeDialog();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});
