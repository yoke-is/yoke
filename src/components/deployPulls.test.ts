// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn() }));
import { call } from "../app";
import { pullRequestSection } from "./deployPulls";

const pulls = [
  { number: 8, title: "Improve search", author: "wren", created_at: "2026-12-15T09:00:00Z" },
  { number: 3, title: "Test search", author: "ada", created_at: "2026-12-11T09:00:00Z" },
  { number: 5, title: "Document search", author: "ada", created_at: "2026-12-13T09:00:00Z" },
];
const rows = (view: HTMLElement) => [...view.querySelectorAll<HTMLElement>("li[data-pull]")].map(row => Number(row.dataset.pull));
function change(view: HTMLElement, label: string, value: string) {
  const field = [...view.querySelectorAll("label")].find(el => el.querySelector("span")?.textContent === label)!;
  const select = field.querySelector("select")!;
  select.value = value;
  select.dispatchEvent(new Event("change"));
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("sorts by age and author and filters to an author without dropping the original rows", async () => {
  vi.mocked(call).mockResolvedValue(12);
  const view = () => pullRequestSection("sort", "example/project", pulls);
  expect(rows(view())).toEqual([8, 5, 3]);
  change(view(), "Sort by", "oldest");
  expect(rows(view())).toEqual([3, 5, 8]);
  change(view(), "Sort by", "author");
  expect(rows(view())).toEqual([5, 3, 8]);
  change(view(), "Author", "ada");
  expect(rows(view())).toEqual([5, 3]);
  expect(view().querySelector("a")?.getAttribute("href")).toBe("https://github.com/example/project/pull/5");
  change(view(), "Author", "");
  expect(rows(view())).toEqual([5, 3, 8]);
  await vi.waitFor(() => expect(view().textContent).toContain("12 PRs merged"));
});

it("keeps the selected period's count when an older request resolves later", async () => {
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
  let older!: (count: number) => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise<number>(resolve => { older = resolve; }))
    .mockResolvedValueOnce(0).mockResolvedValueOnce(null);
  const view = () => pullRequestSection("range", "example/project", []);
  view();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("deploy_merged_count", {
    id: "range", repository: "example/project", since: "2026-11-16T12:00:00Z",
  }));
  change(view(), "Merged in", "7");
  await vi.waitFor(() => expect(view().textContent).toContain("0 PRs merged"));
  expect(call).toHaveBeenLastCalledWith("deploy_merged_count", {
    id: "range", repository: "example/project", since: "2026-12-09T12:00:00Z",
  });
  older(23);
  await Promise.resolve();
  expect(view().textContent).toContain("0 PRs merged");
  change(view(), "Merged in", "90");
  await vi.waitFor(() => expect(view().textContent).toContain("Merged count unavailable"));
  expect(view().textContent).toContain("No open pull requests.");
});

it("spells an author's name as they do, and still filters by their login", () => {
  vi.mocked(call).mockResolvedValue(1);
  const view = () => pullRequestSection("spelled", "example/project", [...pulls, { number: 9, title: "Ship search", author: "drodio", created_at: "2026-12-16T09:00:00Z" }]);
  expect(view().textContent).toContain("@DROdio");
  change(view(), "Author", "drodio");
  expect(rows(view())).toEqual([9]);
  expect(view().textContent).not.toMatch(/drodio/);
  expect(pullRequestSection("spelled", "example/project", []).textContent).toContain("No open pull requests from @DROdio.");
});
