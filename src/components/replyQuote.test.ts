// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { replyQuote } from "./replyQuote";
it("shows a compact quote and linked message pill without interpreting message markup", () => {
  const show = vi.fn(); const remove = vi.fn();
  const el = replyQuote({ id: "01M9MAJBPEPKKS6V7RJBGMYF46", source: "reply|id|file", from: "AD", text: '<script>quote</script>' }, show, remove);
  expect(el.textContent).toContain("RE:"); expect(el.textContent).toContain("msg-BGMYF46");
  expect(el.querySelector("script")).toBeNull(); expect(el.textContent).toContain('<script>quote</script>');
  el.querySelector<HTMLButtonElement>(".msg-pill")!.click(); expect(show).toHaveBeenCalledOnce();
  el.querySelector<HTMLButtonElement>(".reply-cancel")!.click(); expect(remove).toHaveBeenCalledOnce();
});

it("keeps the quote readable when the original is no longer in the loaded thread", () => {
  const el = replyQuote({ id: "A", source: "reply|A|file", from: "AD", text: "Saved quote" }, null);
  expect(el.querySelector<HTMLButtonElement>(".msg-pill")!.disabled).toBe(true);
  expect(el.textContent).toContain("Original unavailable");
  expect(el.textContent).toContain("Saved quote");
});
