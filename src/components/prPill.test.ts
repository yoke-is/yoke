// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { prPill, prText, rereadPrPills } from "./prPill";
import { markdown } from "./markdownView";
import { observeStop } from "../stopSignal";
const app = vi.hoisted(() => ({ call: vi.fn(async () => null), state: { role: "host" } }));
vi.mock("../app", () => app);
const ref = { kind: "pr" as const, text: "PR #326", repo: null, number: 326 };
it("resolves shorthand to a clickable merged pill and shares duplicate reads", async () => {
  let finish!: (value: unknown) => void;
  const request = new Promise(resolve => { finish = resolve; });
  const destination = { repo: "team/app", url: "https://github.com/team/app/pull/326", state: null };
  const invoke = vi.fn((cmd: string, args?: Record<string, unknown>) =>
    cmd !== "pull_request" ? Promise.resolve(null) : args?.destinationOnly ? Promise.resolve(destination) : request);
  const first = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  const second = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(first.disabled).toBe(false);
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

it("opens project shorthand while its state lookup is still pending", async () => {
  const url = "https://github.com/team/app/pull/326";
  let finish!: (value: unknown) => void;
  const state = new Promise(resolve => { finish = resolve; });
  const invoke = vi.fn((cmd: string, args?: Record<string, unknown>) => {
    if (cmd !== "pull_request") return Promise.resolve(null);
    return args?.destinationOnly ? Promise.resolve({ repo: "team/app", url, state: null }) : state;
  });
  const pill = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  try {
    await vi.waitFor(() => expect(pill.disabled).toBe(false));
    pill.click();
    expect(invoke).toHaveBeenLastCalledWith("open_url", { url });
  } finally {
    finish({ repo: "team/app", url, state: null });
  }
});
it("decorates prose and PR links while leaving code and unrelated links literal", async () => {
  app.call.mockResolvedValue(null);
  const host = document.createElement("div");
  host.append(...markdown("PR #326 and yoke-site#58. `PR #21` [review](https://github.com/team/app/pull/12) [PR #55](https://example.com)\n\n```\nPR #24\n```", undefined, undefined, undefined, undefined, "p"));
  expect(host.querySelectorAll(".pr-pill")).toHaveLength(3);
  expect(host.querySelector("code .pr-pill")).toBeNull();
  expect(host.querySelector("a .pr-pill")).toBeNull();
  expect(host.querySelector('a[data-href="https://example.com"]')?.textContent).toBe("PR #55");
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("pull_request", { id: "p", repo: null, number: 326, destinationOnly: true }));
  const spans = prText("issue #12", "p");
  expect(spans).toEqual(["issue #12"]);
});

it("keeps PR context across emphasis without taking it from code", () => {
  const h = document.createElement("div");
  h.append(...markdown("PR **#337** and _#338_.\n\n`PR` issue #339", undefined, undefined, undefined, undefined, "p"));
  expect(h.querySelectorAll(".pr-pill")).toHaveLength(2);
  expect(h.querySelector("strong .pr-pill")).not.toBeNull();
  const struck = document.createElement("div");
  struck.append(...markdown("~~The PR~~ #337", undefined, undefined, undefined, undefined, "p"));
  expect(struck.querySelectorAll(".pr-pill")).toHaveLength(1);
});

it("resolves shorthand destinations even while every state slot is busy", async () => {
  const gates: (() => void)[] = [];
  let released = false;
  const info = { repo: "team/app", url: "https://github.com/team/app/pull/1", state: "merged" };
  const invoke = vi.fn((_: string, args?: Record<string, unknown>) => args?.destinationOnly
    ? Promise.resolve({ ...info, state: null })
    : released ? Promise.resolve(info) : new Promise(resolve => gates.push(() => resolve(info))));
  try {
    Array.from({ length: 50 }, (_, i) => prPill({ ...ref, repo: "team/other", number: i + 100 }, "p", invoke as never));
    await vi.waitFor(() => expect(gates).toHaveLength(50));
    const pills = Array.from({ length: 60 }, (_, i) => prPill({ ...ref, number: i + 100 }, "p", invoke as never) as HTMLButtonElement);
    await vi.waitFor(() => expect(pills.every(p => !p.disabled)).toBe(true));
    expect(pills.at(-1)?.dataset.href).toBe("https://github.com/team/app/pull/159");
    expect(gates).toHaveLength(50);
    expect(invoke.mock.calls.filter(([, args]) => args?.destinationOnly)).toHaveLength(1);
    gates.splice(0).forEach(done => done());
    await vi.waitFor(() => expect(gates).toHaveLength(50));
    gates.splice(0).forEach(done => done());
    await vi.waitFor(() => expect(gates).toHaveLength(10));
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
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("does not query the host GitHub login for guests", async () => {
  app.state.role = "guest";
  app.call.mockClear();
  try {
    const pill = prPill({ ...ref, number: 999, repo: "team/app" }, "guest");
    await vi.waitFor(() => expect(pill.textContent).toContain("state unavailable"));
    expect(app.call).not.toHaveBeenCalled();
    expect(pill.dataset.href).toBe("https://github.com/team/app/pull/999");
    pill.click();
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("open_url", { url: "https://github.com/team/app/pull/999" }));
  } finally { app.state.role = "host"; }
});
it("refreshes an expired state instead of retaining it indefinitely", async () => {
  const invoke = vi.fn(async () => ({repo: "team/app", url: "https://github.com/team/app/pull/1000", state: "open"}));
  const r = { ...ref, repo: "team/app", number: 1000 };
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
it("reads the pills a list keeps again after a minute, except merged ones, which can't change", async () => {
  observeStop(false);
  const states: Record<number, string> = { 41: "open", 42: "merged" };
  const invoke = vi.fn(async (_: string, args?: Record<string, unknown>) => ({ repo: "team/app", url: `https://github.com/team/app/pull/${args!.number}`, state: states[args!.number as number] }));
  const [open, merged] = [41, 42].map(number => prPill({ ...ref, repo: "team/app", number }, "p", invoke as never));
  const list = document.createElement("div");
  list.append(open, merged);
  await vi.waitFor(() => expect([open.dataset.state, merged.dataset.state]).toEqual(["open", "merged"]));
  const icon = open.querySelector("svg");
  rereadPrPills(list);
  await new Promise(r => setTimeout(r));
  expect(invoke).toHaveBeenCalledTimes(2);
  // Nothing new, so nothing under the pointer is replaced: that would lose a click.
  expect(open.querySelector("svg")).toBe(icon);
  states[41] = "closed";
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_001);
  try {
    const mark = open.querySelector("svg")!.innerHTML;
    // Nobody can see a hidden window, and a stopped app is refused, so neither asks.
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    rereadPrPills(list);
    hidden.mockRestore();
    observeStop(true);
    rereadPrPills(list);
    await new Promise(r => setTimeout(r));
    expect(invoke).toHaveBeenCalledTimes(2);
    observeStop(false);
    rereadPrPills(list);
    await vi.waitFor(() => expect(open.dataset.state).toBe("closed"));
    expect(open.querySelector("svg")!.innerHTML).not.toBe(mark);
    // A new pill for the merged one is drawn from the first read too.
    const again = prPill({ ...ref, repo: "team/app", number: 42 }, "p", invoke as never);
    await vi.waitFor(() => expect(again.dataset.state).toBe("merged"));
    expect(invoke.mock.calls.map(([, args]) => args!.number)).toEqual([41, 42, 41]);
    // One that can't be read any more says so, instead of keeping the state it had.
    invoke.mockRejectedValue(new Error("offline"));
    clock.mockImplementation(() => realNow() + 120_002);
    rereadPrPills(list);
    await vi.waitFor(() => expect(open.textContent).toContain("state unavailable"));
    expect(open.dataset.state).toBeUndefined();
    expect(open.querySelector("svg")!.innerHTML).toBe(mark);
  } finally { clock.mockRestore(); }
});
it("opens resolved shorthand even when GitHub cannot report a state", async () => {
  const invoke = vi.fn(async () => ({ repo: "team/app", url: "https://github.com/team/app/pull/326", state: null }));
  const pill = prPill(ref, "p", invoke as never) as HTMLButtonElement;
  await vi.waitFor(() => expect(pill.textContent).toContain("state unavailable"));
  expect(pill.disabled).toBe(false);
  expect(pill.dataset.state).toBeUndefined();
  expect(pill.title).toContain("Couldn't confirm this pull request exists");
  pill.click();
  expect(invoke).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/team/app/pull/326" });
});

it("retries the state of a mounted pill after a failure", async () => {
  vi.useFakeTimers();
  const url = "https://github.com/team/app/pull/326";
  const invoke = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ repo: "team/app", url, state: "open" });
  const pill = prPill({ ...ref, repo: "team/app" }, "p", invoke as never);
  document.body.append(pill);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(pill.textContent).toContain("state unavailable");
    await vi.advanceTimersByTimeAsync(60_250);
    expect(pill.dataset.state).toBe("open");
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    pill.remove();
    vi.useRealTimers();
  }
});

it("shows a number to confirm as text until GitHub says the pull request exists, then as its pill", async () => {
  const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) =>
    args?.number === 955 ? { repo: "team/app", url: "https://github.com/team/app/pull/955", state: "open" } : { repo: "team/app", url: "https://github.com/team/app/pull/956", state: null });
  const line = document.createElement("p");
  line.append(...prText("See #955 and #956", "confirm-project", t => [t], invoke as never, false, true));
  document.body.replaceChildren(line);
  expect(line.querySelector(".pr-pill")).toBeNull();
  expect(line.textContent).toBe("See #955 and #956");
  await vi.waitFor(() => expect(line.querySelector(".pr-pill")?.getAttribute("data-href")).toBe("https://github.com/team/app/pull/955"));
  expect(line.querySelectorAll(".pr-pill")).toHaveLength(1);
  expect(line.textContent).toMatch(/^See #955 · open and #956$/);
  expect(invoke).toHaveBeenCalledWith("pull_request", { id: "confirm-project", repo: "team/app", number: 956 });
});

it("reads nine open pull requests together, about ten times in ten minutes, however they came on screen", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  observeStop(false);
  try {
    const merged = new Set<number>();
    const asked: { at: number; number: number }[] = [];
    const invoke = vi.fn(async (_: string, args?: Record<string, unknown>) => {
      const number = args!.number as number;
      asked.push({ at: Date.now(), number });
      return { repo: "team/app", url: `https://github.com/team/app/pull/${number}`, state: merged.has(number) ? "merged" : "open" };
    });
    const list = document.createElement("div");
    // One comes on screen every 5 seconds, as a chat fills; the list looks again every 4.
    for (let i = 0; i < 9; i++) setTimeout(() => list.append(prPill({ ...ref, repo: "team/app", number: 700 + i }, "p", invoke as never)), i * 5_000);
    const poll = setInterval(() => rereadPrPills(list), 4_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(list.children).toHaveLength(9);
    asked.length = 0;
    await vi.advanceTimersByTimeAsync(600_000);
    // Those asked in the same instant go to GitHub in one call.
    const calls = new Set(asked.map(a => a.at)).size;
    expect(calls).toBeGreaterThanOrEqual(9);
    expect(calls).toBeLessThanOrEqual(11);
    expect(asked.filter(a => a.at === asked[0].at).map(a => a.number)).toEqual([700, 701, 702, 703, 704, 705, 706, 707, 708]);
    // One that merges shows it within about a minute, whenever that is.
    merged.add(704);
    await vi.advanceTimersByTimeAsync(65_000);
    expect((list.children[4] as HTMLElement).dataset.state).toBe("merged");
    clearInterval(poll);
  } finally { vi.useRealTimers(); }
});

it("reads again after the Mac's clock is set back", async () => {
  const invoke = vi.fn(async () => ({ repo: "team/app", url: "https://github.com/team/app/pull/1001", state: "open" }));
  const r = { ...ref, repo: "team/app", number: 1001 };
  const realNow = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 86_400_000);
  try {
    const ahead = prPill(r, "p", invoke as never);
    await vi.waitFor(() => expect(ahead.dataset.state).toBe("open"));
    clock.mockImplementation(realNow);
    const back = prPill(r, "p", invoke as never);
    await vi.waitFor(() => expect(back.dataset.state).toBe("open"));
    expect(invoke).toHaveBeenCalledTimes(2);
    // And only once: the next one shares that read.
    const next = prPill(r, "p", invoke as never);
    await vi.waitFor(() => expect(next.dataset.state).toBe("open"));
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it("confirms bare numbers through one look at the project's repository, and shares the read with their pills", async () => {
  const invoke = vi.fn(async (_: string, args?: Record<string, unknown>) => ({ repo: "team/app", url: "", state: args?.destinationOnly ? null : "open" }));
  const host = document.createElement("div");
  host.append(...prText("see #811 and #812", "p", t => [t], invoke as never, false, true));
  await vi.waitFor(() => expect(host.querySelectorAll('.pr-pill[data-state="open"]')).toHaveLength(2));
  expect(invoke.mock.calls.map(([, args]) => args)).toEqual([
    { id: "p", repo: null, number: 811, destinationOnly: true },
    { id: "p", repo: "team/app", number: 811 },
    { id: "p", repo: "team/app", number: 812 },
  ]);
});

describe("a pull request already looked up", () => {
  const info = (repo: string, state: string | null) => ({ repo, url: "", state });
  const answers = (repo = "team/app") => vi.fn(async (_: string, args?: Record<string, unknown>) => info(repo, args?.destinationOnly ? null : "open"));
  const drawn = (text: string, invoke: unknown) => { const line = document.createElement("p"); line.append(...prText(text, "p", t => [t], invoke as never, false, true)); return line; };
  const pills = (line: HTMLElement) => [...line.querySelectorAll<HTMLButtonElement>(".pr-pill")];

  it("is drawn as a pill that can take focus, even once its state is due to be read again", async () => {
    const invoke = answers();
    const forms = [["PR #12", 12], ["app#13", 13], ["see #1234", 1234]] as const;
    const first = forms.map(([text]) => drawn(text, invoke));
    // The bare number says nothing of a pull request, so it waits to be confirmed.
    expect(first.map(line => pills(line).length)).toEqual([1, 1, 0]);
    await vi.waitFor(() => expect(first.flatMap(pills).map(x => x.dataset.state)).toEqual(["open", "open", "open"]));
    const realNow = Date.now.bind(Date);
    for (const later of [0, 60_001]) {
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + later);
      try {
        const again = forms.map(([text]) => drawn(text, invoke)).flatMap(pills);
        expect(again.map(x => [x.disabled, x.dataset.href])).toEqual(forms.map(([, n]) => [false, `https://github.com/team/app/pull/${n}`]));
        await vi.waitFor(() => expect(again.every(x => x.dataset.state === "open")).toBe(true));
      } finally { clock.mockRestore(); }
    }
  });

  it("opens where its project's repository is now, once that is read again", async () => {
    let repo = "team/app";
    const invoke = vi.fn(async (_: string, args?: Record<string, unknown>) => info(args?.repo as string ?? repo, args?.destinationOnly ? null : "open"));
    const first = drawn("PR #12", invoke);
    await vi.waitFor(() => expect(pills(first)[0].dataset.state).toBe("open"));
    repo = "team/moved";
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_001);
    try {
      const [pill] = pills(drawn("PR #12", invoke));
      await vi.waitFor(() => expect(pill.dataset.href).toBe("https://github.com/team/moved/pull/12"));
      expect(pill.disabled).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it("stays text, or opens nothing, when the look found nothing", async () => {
    const none = vi.fn(async () => null);
    const nowhere = drawn("PR #12", none);
    await vi.waitFor(() => expect(nowhere.textContent).toContain("state unavailable"));
    const unconfirmed = vi.fn(async () => info("team/app", null));
    const plain = drawn("see #1234", unconfirmed);
    await vi.waitFor(() => expect(unconfirmed).toHaveBeenCalledTimes(2));
    await new Promise(r => setTimeout(r));
    expect(pills(drawn("PR #12", none)).map(x => x.disabled)).toEqual([true]);
    expect([plain, drawn("see #1234", unconfirmed), drawn("see #1234", none)].map(x => pills(x).length)).toEqual([0, 0, 0]);
  });
});
