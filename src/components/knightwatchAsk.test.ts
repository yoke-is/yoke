// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), setView: vi.fn(), state: { role: "host", status: new Map() } }));
vi.mock("../chat", () => ({ sendMessage: vi.fn() }));
vi.mock("./chatView", () => ({ showInChat: vi.fn() }));
vi.mock("./composer", () => ({ writeRequest: vi.fn() }));
import { call } from "../app";
import type { Project } from "../logic";
import { knightwatchSection, type KnightwatchReview } from "./deployView";
import { knightwatchAsk, POLL_MS, type Ask, type Pull } from "./knightwatchAsk";

const ready = { ready: true, installed: true, missing: [] };
const pull = (number: number, over: Partial<Pull> = {}): Pull => ({ number, title: `Title ${number}`, head: "aaaaaaa111", review: null, ...over });
const saved = (pr: number, over: Partial<KnightwatchReview> = {}): KnightwatchReview =>
  ({ pr, state: "approved", reviewed_sha: "aaaaaaa111", at: "t", current_head: "aaaaaaa111", stale: false, unchecked: false, reasons: [], probes: [], ...over });
const ask = (pulls: Pull[] | null, over: Partial<Ask> = {}): Ask =>
  ({ project: "p", pulls, mode: "on-request", setup: ready, installing: false, asking: null, review: vi.fn(), install: vi.fn(), ...over });
const row = (el: HTMLElement, pr: number) => el.querySelector<HTMLElement>(`[data-pr="${pr}"]`)!;
const label = (el: HTMLElement, pr: number) => row(el, pr).querySelector(".deploy-kw-state")!.textContent;
const go = (el: HTMLElement, pr: number) => row(el, pr).querySelector<HTMLButtonElement>(".deploy-kw-review");

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); document.body.replaceChildren(); });

it("offers a review only where the current commit has no finished verdict, and asks for that one", () => {
  const a = ask([pull(1), pull(2), pull(3), pull(4), pull(5, { review: "running" }), pull(6, { review: "failed" })]);
  const el = knightwatchSection([
    saved(2),
    // The inspection still thinks this one is current; the head just read says otherwise.
    saved(3, { reviewed_sha: "bbbbbbb222", current_head: "bbbbbbb222" }),
    saved(4, { state: "failed", reasons: ["Incomplete."] }),
  ], a)!;
  expect([1, 2, 3, 4, 5, 6].map(n => label(el, n))).toEqual(["No verdict", "Approved", "Stale", "Review failed", "Reviewing", "Review failed"]);
  expect([1, 2, 3, 4, 5, 6].map(n => go(el, n)?.textContent)).toEqual(["Review now", undefined, "Review again", "Review again", undefined, "Review again"]);
  expect(el.textContent).toContain("cost not measured. Nothing is posted to GitHub.");
  go(el, 3)!.click();
  expect(a.review).toHaveBeenCalledWith(3);
});

it("offers no review of a pull request that is refused here, and says why", () => {
  const refused = "This pull request comes from a fork, so Knightwatch doesn't review it on this Mac.";
  const a = ask([pull(1, { refused }), pull(2, { refused: null }), pull(3, { refused })], { mode: "automatic" });
  const el = knightwatchSection([saved(3, { reviewed_sha: "bbbbbbb222" })], a)!;
  expect([1, 2, 3].map(n => go(el, n)?.textContent)).toEqual([undefined, "Review now", undefined]);
  expect([1, 2, 3].map(n => row(el, n).textContent!.includes("comes from a fork"))).toEqual([true, false, true]);
  expect(el.textContent).toContain("New commits are reviewed on their own, except on pull requests from forks.");
});

it("offers nothing while Off or not set up, and says which", () => {
  const off = knightwatchSection([saved(1)], ask(null, { mode: "off", setup: undefined }))!;
  expect(off.textContent).toContain("Knightwatch is off for this project");
  expect(label(off, 1)).toBe("Approved");
  expect(go(off, 1)).toBeNull();
  const a = ask([pull(1), pull(2, { review: "pending" })], { setup: { ready: false, installed: false, missing: ["Sign in to Codex: codex login"] } });
  const el = knightwatchSection([], a)!;
  expect(el.textContent).toContain("Sign in to Codex");
  expect(row(el, 2).textContent).toContain("Starts once setup is done.");
  expect(go(el, 1)).toBeNull();
  el.querySelector<HTMLButtonElement>(".deploy-kw-install")!.click();
  expect(a.install).toHaveBeenCalledTimes(1);
  const checking = knightwatchSection([], ask([pull(1)], { setup: undefined }))!;
  expect(checking.textContent).toContain("Checking setup…");
  expect(go(checking, 1)).toBeNull();
});

it("keeps a saved verdict whose pull request isn't in the list", () => {
  const el = knightwatchSection([saved(2), saved(9)], ask([pull(2)]))!;
  expect([...el.querySelectorAll("[data-pr]")].map(r => r.getAttribute("data-pr"))).toEqual(["2", "9"]);
});

it("keeps the saved verdicts and says why when the pull requests can't be read", () => {
  const el = knightwatchSection([saved(2)], ask(null, { error: "Check this Mac's GitHub sign-in." }))!;
  expect(label(el, 2)).toBe("Approved");
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("GitHub sign-in");
});

it("follows an asked-for review until it ends, then has its verdict read once", async () => {
  const p = { id: "follow" } as Project;
  const finished = vi.fn();
  let review: Pull["review"] = null;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "knightwatch_pulls") return { mode: "on-request", pulls: [pull(7, { review })] };
    if (cmd === "knightwatch_review") { review = "running"; return null; }
    return ready;
  });
  const draw = () => { const el = knightwatchSection([], knightwatchAsk(p, finished)); document.body.replaceChildren(...(el ? [el] : [])); return el; };
  expect(draw()).toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  go(draw()!, 7)!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(call).toHaveBeenCalledWith("knightwatch_review", { id: "follow", pr: 7 });
  expect(label(draw()!, 7)).toBe("Reviewing");
  review = null;
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(POLL_MS);
  expect(finished).toHaveBeenCalledTimes(1);
  const reads = vi.mocked(call).mock.calls.length;
  draw();
  await vi.advanceTimersByTimeAsync(POLL_MS * 4);
  expect(vi.mocked(call).mock.calls.length).toBe(reads);
});

it("stops looking once the tab is closed, and shows a refusal in its own words", async () => {
  const p = { id: "closed" } as Project;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "knightwatch_pulls") return { mode: "automatic", pulls: [pull(7, { review: "running" }), pull(8)] };
    if (cmd === "knightwatch_review") throw { kind: "failed", message: "Pull request #8 is no longer open." };
    return ready;
  });
  knightwatchAsk(p, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  knightwatchAsk(p, vi.fn())!.review(8);
  await vi.advanceTimersByTimeAsync(0);
  expect(knightwatchAsk(p, vi.fn())!.error).toBe("Pull request #8 is no longer open.");
  const reads = vi.mocked(call).mock.calls.length;
  await vi.advanceTimersByTimeAsync(POLL_MS * 4);
  expect(vi.mocked(call).mock.calls.length).toBe(reads);
});
