// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../app", () => ({ call: vi.fn(async () => null) }));
const writeText = vi.fn(async (_t: string) => {});
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

const { codeBlock, codeChip } = await import("./codeSnippet");
const { markdown } = await import("./markdownView");
const { COPIED_MS } = await import("./copyButton");

beforeEach(() => writeText.mockClear());
afterEach(() => vi.useRealTimers());

describe("code and commands", () => {
  it("an inline command is a code span with a copy button right after it", () => {
    const chip = codeChip("plow chat list --pretty");
    expect([...chip.children].map((c) => c.tagName)).toEqual(["CODE", "BUTTON"]);
    expect(chip.querySelector("code")!.textContent).toBe("plow chat list --pretty");
    expect(chip.querySelector("button")!.getAttribute("aria-label")).toBe("Copy");
  });

  it("copies exactly the text shown, then shows a check for a moment", async () => {
    vi.useFakeTimers();
    const text = "PLOW_HOME='/a b/.plow' plow chat list --pretty";
    const btn = codeChip(text).querySelector("button")!;
    btn.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(text));
    expect(btn.classList.contains("copied")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("Copied");
    vi.advanceTimersByTime(COPIED_MS);
    expect(btn.classList.contains("copied")).toBe(false);
  });

  it("a code block keeps its copy button outside the scrolling <pre>, and copies the block's text", async () => {
    const block = codeBlock("npm ci\nnpm test");
    expect(block.className).toBe("code-block");
    expect(block.querySelector("pre code")!.textContent).toBe("npm ci\nnpm test");
    expect(block.querySelector("pre button")).toBeNull();
    block.querySelector<HTMLElement>(":scope > button")!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("npm ci\nnpm test"));
  });

  it("chat Markdown shows inline code and code blocks the same way", () => {
    const [p, block] = markdown("Run `bd ready` first.\n\n```sh\nbd close x\n```");
    expect(p.querySelector(".code-chip code")!.textContent).toBe("bd ready");
    expect(p.textContent).toBe("Run bd ready first.");
    expect(block.className).toBe("code-block");
    expect(block.querySelector("pre code")!.textContent).toBe("bd close x");
  });

  it("code inside a link has no copy button, so a click only opens the link", () => {
    const [p] = markdown("See [`bd ready`](https://example.com/docs) for more.");
    const a = p.querySelector("a")!;
    expect(a.querySelector("code")!.textContent).toBe("bd ready");
    expect(a.querySelector("button")).toBeNull();
  });
});

describe("codeRuns", () => {
  it("leaves text without code alone, and a lone backtick as text", async () => {
    const { codeRuns } = await import("./codeSnippet");
    expect(codeRuns("plain words\nsecond line")).toEqual(["plain words\nsecond line"]);
    expect(codeRuns("it's a ` tick")).toEqual(["it's a ` tick"]);
    const [before, chip, after] = codeRuns("run `a` now");
    expect([before, (chip as HTMLElement).querySelector("code")!.textContent, after]).toEqual(["run ", "a", " now"]);
  });

  it("draws a fenced block (CRLF too) as a code block holding just its lines; an unclosed fence stays text", async () => {
    const { codeRuns } = await import("./codeSnippet");
    const [lead, block, tail] = codeRuns("Then:\r\n```sh\r\nnpm test\r\nnpm run build\r\n```\r\ndone");
    expect([lead, (block as HTMLElement).querySelector("pre")!.textContent, tail]).toEqual(["Then:", "npm test\nnpm run build", "done"]);
    expect(codeRuns("```sh\nnever closed")).toEqual(["```sh\nnever closed"]);
  });
});

it("decorates only prose while preserving inline and fenced code controls", async () => {
  const { codeRuns } = await import("./codeSnippet");
  const root = document.createElement("div");
  root.append(...codeRuns("demo-2 beside `demo-2`\n```sh\ndemo-2\n```", (text) => [text.replaceAll("demo-2", "task-2")]));
  expect(root.firstChild!.textContent).toContain("task-2");
  expect(root.querySelector(".code-chip code")!.textContent).toBe("demo-2");
  expect(root.querySelector(".code-block pre")!.textContent).toBe("demo-2");
});
