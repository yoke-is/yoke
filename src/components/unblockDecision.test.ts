// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { unblockDecision } from "./unblockDecision";
it("offers a change draft for a completed Concierge decision without sending anything", () => {
  const change = vi.fn();
  const button = unblockDecision("Unblocked task-abcd.2: I decided to use the reversible option.\nReason: easiest to change.", change)!;
  expect(button.textContent).toBe("Change decision");
  expect(change).not.toHaveBeenCalled(); button.click();
  expect(change).toHaveBeenCalledWith("Unblocked task-abcd.2: I decided to use the reversible option.");
});
it.each(["I might unblock task-abcd", "Unblocked task-abcd: I plan to decide", "`Unblocked task-abcd: I decided X`", "Suggestion: Unblocked task-abcd: I decided X", "Unblocked task-abcd: I decided "])("leaves suggestions and quoted examples without a success control: %s", text => {
  expect(unblockDecision(text, vi.fn())).toBeNull();
});
it("recognizes the same completed-decision format when its first line is bold", () => {
  const change = vi.fn();
  unblockDecision("**Unblocked task-abcd: I decided blue.**", change)!.click();
  expect(change).toHaveBeenCalledWith("Unblocked task-abcd: I decided blue.");
});

it.each(["<!-- yoke:quiet -->", "<!-- yoke:quiet -->\n<!-- yoke:needs-answer -->"])("keeps Change decision under leading markers: %s", marker => {
  const change = vi.fn();
  const action = unblockDecision(`${marker}\nUnblocked task-abcd: I decided blue.`, change);
  expect(action).not.toBeNull(); action!.click();
  expect(change).toHaveBeenCalledWith("Unblocked task-abcd: I decided blue.");
});
