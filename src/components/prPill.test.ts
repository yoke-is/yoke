// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { prPill, prText } from "./prPill";
import { markdown } from "./markdownView";
const app = vi.hoisted(() => ({ call: vi.fn(async () => null), state: { role: "host" } }));
vi.mock("../app", () => app);
const ref = { kind: "pr" as const, text: "PR #326", repo: null, number: 326 };
it("resolves shorthand to a clickable merged pill and shares duplicate reads", async () => {
  let finish!: (value: unknown) => void;
  const request = new Promise(resolve => { finish = resolve; });
  const invoke = vi.fn((cmd: string) => cmd === "pull_request" ? request : Promise.resolve(null));
  const first = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  const second = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  expect(first.disabled).toBe(true);
  finish({ repo: "team/app", url: "https://github.com/team/app/pull/326", state: "merged" });
  await vi.waitFor(() => expect(first.dataset.state).toBe("merged"));
  expect(second.dataset.state).toBe("merged");
  expect(first.disabled).toBe(false);
  first.click();
  expect(invoke).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/team/app/pull/326" });
});
it("keeps a known destination clickable when lookup fails, without guessing its state", async () => {
  const invoke = vi.fn(async (cmd: string) => { if (cmd === "pull_request") throw new Error("offline"); });
  const pill = prPill({ ...ref, repo: "team/app" }, null, invoke as never) as HTMLButtonElement;
  await vi.waitFor(() => expect(pill.textContent).toContain("state unavailable"));
  expect(pill.dataset.state).toBeUndefined();
  expect(pill.title).toContain("Couldn't confirm this pull request exists");
  expect(pill.disabled).toBe(false);
  pill.click();
  expect(invoke).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/team/app/pull/326" });
});
it("decorates prose and PR links while leaving code and unrelated links literal", async () => {
  app.call.mockResolvedValue(null);
  const host = document.createElement("div");
  host.append(...markdown("PR #326 and yoke-site#58. `PR #21` [review](https://github.com/team/app/pull/12) [PR #55](https://example.com)\n\n```\nPR #24\n```", undefined, undefined, undefined, undefined, "p"));
  expect(host.querySelectorAll(".pr-pill")).toHaveLength(3);
  expect(host.querySelector("code .pr-pill")).toBeNull();
  expect(host.querySelector("a .pr-pill")).toBeNull();
  expect(host.querySelector('a[data-href="https://example.com"]')?.textContent).toBe("PR #55");
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: null, number: 326 }));
  const spans = prText("issue #12", "p");
  expect(spans).toEqual(["issue #12"]);
});

it("keeps PR context across emphasis without taking it from code", () => {
  const h = document.createElement("div");
  h.append(...markdown("PR **#337** and _#338_.\n\n`PR` issue #339", undefined, undefined, undefined, undefined, "p"));
  expect(h.querySelectorAll(".pr-pill")).toHaveLength(2);
  expect(h.querySelector("strong .pr-pill")).not.toBeNull();
});

it("bounds distinct automatic reads to four concurrent commands", async () => {
  const gates: (() => void)[] = [];
  let released = false;
  const info = { repo: "team/app", url: "https://github.com/team/app/pull/1", state: "merged" };
  const invoke = vi.fn(() => released ? Promise.resolve(info) : new Promise(resolve => gates.push(() => resolve(info))));
  try {
    const pills = Array.from({length: 8}, (_, i) => prPill({ ...ref, number: i + 100 }, "p", invoke as never));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
    gates.splice(0).forEach(done => done());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(8));
    gates.splice(0).forEach(done => done());
    await vi.waitFor(() => expect(pills.every(p => p.dataset.state === "merged")).toBe(true));
  } finally {
    released = true;
    gates.splice(0).forEach(done => done());
  }
});
it("retries a stopped refusal on the next render instead of caching it", async () => {
  const invoke = vi.fn().mockRejectedValueOnce({kind: "stopped"}).mockResolvedValue({repo: "team/app", url: "https://github.com/team/app/pull/326", state: "open"});
  const first = prPill(ref, "p", invoke as never);
  await vi.waitFor(() => expect(first.textContent).toContain("state unavailable"));
  const second = prPill(ref, "p", invoke as never);
  await vi.waitFor(() => expect(second.dataset.state).toBe("open"));
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("does not query the host GitHub login for guests", async () => {
  app.state.role = "guest";
  app.call.mockClear();
  try {
    const pill = prPill({ ...ref, number: 999, repo: "team/app" }, "guest");
    await vi.waitFor(() => expect(pill.textContent).toContain("state unavailable"));
    expect(app.call).not.toHaveBeenCalled();
    expect(pill.dataset.href).toBe("https://github.com/team/app/pull/999");
  } finally { app.state.role = "host"; }
});
it("refreshes an expired state instead of retaining it indefinitely", async () => {
  const invoke = vi.fn(async () => ({repo: "team/app", url: "https://github.com/team/app/pull/1000", state: "open"}));
  const r = { ...ref, number: 1000 };
  const first = prPill(r, "p", invoke as never);
  await vi.waitFor(() => expect(first.dataset.state).toBe("open"));
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_001);
  try {
    const pill = prPill(r, "p", invoke as never);
    await vi.waitFor(() => expect(pill.dataset.state).toBe("open"));
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});
it("opens resolved shorthand even when GitHub cannot report a state", async () => {
  const invoke = vi.fn(async () => ({ repo: "team/app", url: "https://github.com/team/app/pull/326", state: null }));
  const pill = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  await vi.waitFor(() => expect(pill.disabled).toBe(false));
  expect(pill.dataset.state).toBeUndefined();
  expect(pill.title).toContain("Couldn't confirm this pull request exists");
  expect(pill.textContent).toContain("state unavailable");
  pill.click();
  expect(invoke).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/team/app/pull/326" });
});
