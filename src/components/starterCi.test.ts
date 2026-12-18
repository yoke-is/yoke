// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn() }));
import { asDiff, ciSection, starterCi, type CiPlan } from "./starterCi";
import { call, render } from "../app";
import type { Project } from "../logic";
afterEach(() => vi.clearAllMocks());

const plan: CiPlan = { repo: "hooli/search", path: ".github/workflows/yoke-ci.yml", kind: "tauri", runner: "macos-latest", content: "name: CI\njobs:\n", digest: "d1" };
const idle = { loading: false, showing: false, busy: null } as const;
const actions = () => ({ show: vi.fn(), cancel: vi.fn(), open: vi.fn(), close: vi.fn(), openUrl: vi.fn() });

it("offers Add CI and says where it runs and who pays, without showing or sending anything yet", () => {
  const a = actions();
  const view = ciSection({ ...idle, value: { plan, reason: null, pending: null } }, a)!;
  expect(view.textContent).toContain("GitHub's Mac runners (macos-latest)");
  expect(view.textContent).toContain("your GitHub account's Actions minutes");
  expect(view.querySelector(".ci-open")).toBeNull();
  view.querySelector<HTMLButtonElement>(".ci-add")!.click();
  expect(a.show).toHaveBeenCalledTimes(1);
  expect(a.open).not.toHaveBeenCalled();
});

it("shows the whole file as added lines before the explicit Open pull request click", () => {
  const a = actions();
  const view = ciSection({ ...idle, showing: true, value: { plan, reason: null, pending: null } }, a)!;
  expect(view.querySelector(".deploy-ci-diff")!.textContent).toBe(".github/workflows/yoke-ci.yml\n+name: CI\n+jobs:");
  expect(view.textContent).toContain("Opens a pull request in hooli/search");
  view.querySelector<HTMLButtonElement>(".ci-open")!.click();
  expect(a.open).toHaveBeenCalledTimes(1);
  view.querySelector<HTMLButtonElement>(".ci-cancel")!.click();
  expect(a.cancel).toHaveBeenCalledTimes(1);
});

it("says why there is no plan", () => {
  const view = ciSection({ ...idle, value: { plan: null, reason: "Starter CI needs the project's origin on GitHub.com.", pending: null } }, actions())!;
  expect(view.textContent).toContain("origin on GitHub.com");
  expect(view.querySelector(".ci-add")).toBeNull();
});

it("shows an open pull request with its undo instead of Add CI", () => {
  const a = actions();
  const view = ciSection({ ...idle, value: { plan, reason: null, pending: { at: 1, project: "p", action: "open", ok: true, repo: "hooli/search", pr: 7, url: "https://github.com/hooli/search/pull/7" } } }, a)!;
  expect(view.querySelector(".ci-add")).toBeNull();
  view.querySelector<HTMLAnchorElement>(".deploy-live")!.click();
  expect(a.openUrl).toHaveBeenCalledWith("https://github.com/hooli/search/pull/7");
  view.querySelector<HTMLButtonElement>(".ci-close")!.click();
  expect(a.close).toHaveBeenCalledTimes(1);
});

it("shows a command the refusal asks for with a copy button", () => {
  const view = ciSection({ ...idle, showing: true, error: "GitHub refused to add a workflow file.", command: "gh auth refresh -h github.com -s workflow", value: { plan, reason: null, pending: null } }, actions())!;
  expect(view.querySelector(".deploy-ci-command code")!.textContent).toBe("gh auth refresh -h github.com -s workflow");
  expect(view.querySelector(".deploy-ci-command button")!.getAttribute("aria-label")).toBe("Copy command");
});

it("asDiff marks every line as added", () => {
  expect(asDiff("a\n\nb\n")).toBe("+a\n+\n+b");
});

it("opens with the digest of the file it showed, then shows the pull request; a refusal shows its reason", async () => {
  const p = { id: "ci-one" } as Project;
  let opened = false;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "starter_ci_state") return { plan, reason: null, pending: opened ? { at: 1, project: "ci-one", action: "open", ok: true, repo: "hooli/search", pr: 7, url: "https://github.com/hooli/search/pull/7" } : null };
    if (cmd === "starter_ci_open") { opened = true; return { at: 1, project: "ci-one", action: "open", ok: true, repo: "hooli/search", pr: 7, url: "u" }; }
    return { at: 2, project: "ci-one", action: "close", ok: false, reason: "Pull request #7 is already merged." };
  });
  starterCi(p);
  await vi.waitFor(() => expect(starterCi(p)?.querySelector(".ci-add")).toBeTruthy());
  starterCi(p)!.querySelector<HTMLButtonElement>(".ci-add")!.click();
  starterCi(p)!.querySelector<HTMLButtonElement>(".ci-open")!.click();
  expect(call).toHaveBeenCalledWith("starter_ci_open", { id: "ci-one", digest: "d1" });
  await vi.waitFor(() => expect(starterCi(p)?.querySelector(".ci-close")).toBeTruthy());
  starterCi(p)!.querySelector<HTMLButtonElement>(".ci-close")!.click();
  await vi.waitFor(() => expect(starterCi(p)!.querySelector("[role=alert]")?.textContent).toBe("Pull request #7 is already merged."));
});

it("waits out a swarm still being prepared, and reads again on the next draw", async () => {
  const p = { id: "ci-preparing" } as Project;
  let ready = false;
  vi.mocked(call).mockImplementation(async () => {
    if (!ready) throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
    return { plan, reason: null, pending: null };
  });
  starterCi(p);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  await new Promise(r => setTimeout(r, 0));
  // Only the draw that showed it reading: a redraw on the refusal would read again at once.
  expect(render).toHaveBeenCalledTimes(1);
  ready = true;
  starterCi(p);
  await vi.waitFor(() => expect(starterCi(p)?.querySelector(".ci-add")).toBeTruthy());
  expect(call).toHaveBeenCalledTimes(2);
  expect(starterCi(p)!.textContent).not.toContain("Couldn't read");
});
