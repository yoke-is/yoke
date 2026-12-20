// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: null, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map(), notice: "" as string | null } };
vi.mock("../app", () => app);
vi.mock("./composer", () => ({ composer: () => document.createElement("div"), writeDecisionChange: vi.fn(), referTo: vi.fn() }));
vi.mock("../chat", async (real) => ({ ...await real<typeof import("../chat")>(), reviewNotice: () => "Reply review: waiting for its reviewer (Project)" }));
const p = { id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "project" } };

it("shows held review status and an ordinary notice side by side", async () => {
  const { chatView } = await import("./chatView");
  app.state.projects = [p];
  app.state.notice = "Couldn't save the guidelines.";
  const view = chatView(p as never);
  const notices = [...view.querySelectorAll(".notice")].map((n) => n.textContent);
  expect(notices).toEqual(["Couldn't save the guidelines.", "Reply review: waiting for its reviewer (Project)"]);
  expect(view.querySelector(".review-notice")!.getAttribute("role")).toBe("status");
});

it("shows held review status on the Board too", async () => {
  const { boardView } = await import("./boardView");
  app.state.projects = [p];
  app.state.notice = "";
  const view = boardView(p as never);
  expect(view.querySelector(".review-notice")?.textContent).toBe("Reply review: waiting for its reviewer (Project)");
});
