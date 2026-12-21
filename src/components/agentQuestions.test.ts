// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ select: vi.fn(), setMode: vi.fn(), render: vi.fn(), state: { role: "host", projects: [] as unknown[], status: new Map(), mode: { kind: "view" } } }));
vi.mock("../app", () => app);
const chat = vi.hoisted(() => ({ events: [] as unknown[] }));
vi.mock("../chat", async (real) => ({ ...(await real<object>()), chat: { threads: { get: () => chat.events }, beadIds: new Map(), beadColumns: new Map(), beadNeedsYou: new Map(), beadClaims: new Map() }, writableAgents: () => new Set(["app"]) }));
vi.mock("../role", async (real) => ({ ...(await real<object>()), viewerIn: () => ({ name: "", role: "host" }) }));
const jump = vi.hoisted(() => ({ showAnswerInChat: vi.fn() }));
vi.mock("./chatView", () => jump);

const { questionsLink } = await import("./agentQuestions");
const { setAnswered } = await import("../answeredAsks");

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

it("opens the project's chat at the oldest question the agent is waiting on", () => {
  const ask = (q: string) => `<!-- yoke:needs-answer -->\n${q}`;
  chat.events = [
    { type: "posted", id: "o1", at: 100, file: "o1.md", text: ask("Which account should I bill?") },
    { type: "posted", id: "o2", at: 200, file: "o2.md", text: ask("Which repo goes first?") },
  ];
  const link = questionsLink(p as never, { name: "sous", role: "sous" }, "agent-asks")!;
  link.click();
  expect(app.select).toHaveBeenCalledWith("p");
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(jump.showAnswerInChat).toHaveBeenCalledTimes(1);
  expect(jump.showAnswerInChat.mock.calls[0][0]).toMatchObject({ project: "p", key: "o1", at: 100 });
});

it("leaves out a question the person marked answered, and drops the line once none waits", () => {
  const ask = (q: string) => `<!-- yoke:needs-answer -->\n${q}`;
  chat.events = [
    { type: "posted", id: "o1", at: 100, file: "o1.md", text: ask("Which account should I bill?") },
    { type: "posted", id: "o2", at: 200, file: "o2.md", text: ask("Which repo goes first?") },
  ];
  const host = { name: "", role: "host" } as const;
  setAnswered(host, "p", "posted|o1", true);
  jump.showAnswerInChat.mockClear();
  const link = questionsLink(p as never, { name: "sous", role: "sous" }, "agent-asks")!;
  link.click();
  expect(jump.showAnswerInChat.mock.calls[0][0]).toMatchObject({ project: "p", key: "o2", at: 200 });
  setAnswered(host, "p", "posted|o2", true);
  expect(questionsLink(p as never, { name: "sous", role: "sous" }, "agent-asks")).toBeNull();
  localStorage.clear();
});
