// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { agentReferences } from "./agentReference";
import { markdown } from "./markdownView";
vi.mock("../app", () => ({ call: vi.fn(), state: { status: new Map() } }));
import type { AgentState, Project } from "../logic";

const p: Project = { id: "one", name: "One", folder: "/one", kitchen: { host: "local", name: "one" }, chief: "AD" };
const roster: AgentState[] = [
  { name: "cx-g", role: "cook", state: "idle", active: null, backend: "codex" },
  { name: "sous", role: "sous", state: "busy", active: null, backend: "claude" },
  { name: "ap-cook", role: "cook", state: "idle", active: null, backend: "claude" },
];

it("decorates known names and aliases in prose, bold and list items with backend icons and exact live targets", () => {
  const open = vi.fn();
  const root = document.createElement("div");
  root.append(...markdown("cx-g spoke to **AD**.\n\n- AP agreed.\n- Unknown stays.\n\n`cx-g` and [AD](https://example.com)", t => agentReferences(p, t, roster, { "ap-cook": "AP" }, open)));
  const pills = [...root.querySelectorAll<HTMLButtonElement>(".agent-pill")];
  expect(pills.map(b => b.textContent)).toEqual(["cx-g", "AD", "AP"]);
  expect(pills.map(b => b.querySelector('[role="img"]')?.getAttribute("aria-label"))).toEqual(["Codex", "Claude Code", "Claude Code"]);
  for (const pill of pills) pill.click();
  expect(open.mock.calls).toEqual([[p, "cx-g"], [p, "sous"], [p, "ap-cook"]]);
  expect(root.querySelector("code button, a button")).toBeNull();
});

it("keeps unknown, embedded, path and ambiguous names literal, and uses only the supplied project roster", () => {
  const text = "cx-gone /cx-g/file cx-g.ts somebody@cx-g AP AD";
  expect(agentReferences(p, text, [], {}, vi.fn())).toEqual([text]);
  const ambiguous = [...roster, { ...roster[0], name: "other" }];
  const out = agentReferences(p, text, ambiguous, { "ap-cook": "AP", other: "AP" }, vi.fn());
  expect(out.filter(x => typeof x !== "string").map(x => (x as HTMLElement).textContent)).toEqual(["AD"]);
});

it("matches literal names, ordinary roster words and punctuation without matching Unicode word neighbours", () => {
  const extra = [...roster, { ...roster[0], name: "c++" }, { ...roster[0], name: "app" }];
  const runs = agentReferences(p, "(cx-g), cx-g. écx-g cx-gé c++ app", extra, {}, vi.fn());
  expect(runs.filter(x => typeof x !== "string").map(x => (x as HTMLElement).textContent)).toEqual(["cx-g", "cx-g", "c++", "app"]);
});

it("leaves aliases ambiguous with another agent's real name unlinked", () => {
  expect(agentReferences(p, "cx-g", roster, { "ap-cook": "cx-g" }, vi.fn())).toEqual(["cx-g"]);
});
