// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({
  call: vi.fn(async (cmd: string, args?: Record<string, unknown>) => cmd === "pull_request" ? { repo: "team/app", url: `https://github.com/team/app/pull/${args!.number}`, state: "open" } : null),
  render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(),
  state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() },
}));
vi.mock("../app", () => app);
vi.mock("../board", () => ({ openBead: vi.fn() }));
it("renders PR references in both people's messages and agent replies with project context", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const p = { id: "p", name: "App", folder: "/app", kitchen: { host: "local", name: "app" } };
  app.state.projects = [p];
  chat.threads.set("p", [
    { type: "sent", id: "pr-chat", at: 1, text: "Review PR #326 and `PR #328`.", to: "p", label: "AD" },
    { type: "reply", id: "pr-chat", at: 2, file: "pr.md", seq: null, is_final: true, text: "PR #327 and yoke-site#58." },
  ] as never);
  const view = chatView(p);
  await vi.waitFor(() => expect(view.querySelectorAll('.pr-pill[data-state="open"]')).toHaveLength(3));
  expect(view.querySelector('code .pr-pill')).toBeNull();
  expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: null, number: 326, destinationOnly: true });
  expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: "yoke-site", number: 58, destinationOnly: true });
});
