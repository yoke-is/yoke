// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import type { BotEvent } from "./bots";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), state: { role: "host", mode: { kind: "view" }, view: "chat", selected: "bot-project", projects: [] as unknown[], status: new Map() } }));
vi.mock("./app", () => app);
vi.mock("./bots", async (original) => ({
  ...await original<typeof import("./bots")>(),
  runBotExchange: vi.fn(async (_alias: string, _body: string, _deps: unknown, emit: (event: BotEvent) => void) => {
    emit({ kind: "reply", alias: "bot", from: "Bot", message: { uid: "reply", body: "Filed task-abcd.", sender: null, created_at: null } });
  }),
}));
it("refreshes bead types after a bot files a previously unknown all-letter display alias", async () => {
  const { chat, sendMessage } = await import("./chat");
  const project = { id: "bot-project", name: "Project", folder: "/work", kitchen: { host: "local", name: "project" } };
  app.state.projects = [project];
  chat.bots = { aliases: { bot: "cht_mock" }, plow_home: null };
  app.call.mockImplementation(async (cmd: string) => cmd === "beads_list" ? [{ id: "yoke-abcd", title: "New work", description: "", status: "open", issue_type: "task", priority: 1, labels: [], parent: null, assignee: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }] : null);
  expect(await sendMessage(project, "@bot File this work")).toBe(true);
  await vi.waitFor(() => expect(chat.beadIds.get(project.id)?.has("yoke-abcd")).toBe(true));
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "beads_list")).toHaveLength(1);
  expect(chat.beadReadPending.has(project.id)).toBe(false);
});
