// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ render: vi.fn() }));
const { trashDialogButton } = await import("./trash");

const act = vi.fn();
let row: HTMLElement;
const dialog = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
const show = () => {
  const trash = row.querySelector<HTMLButtonElement>("button")!;
  trash.focus();
  trash.click();
  return trash;
};

beforeEach(() => {
  act.mockClear();
  row = document.createElement("li");
  row.append("Masson.nyc", trashDialogButton("remove:p1", "Remove Masson.nyc", "Forget Masson.nyc?", "Its folder stays and its Library is deleted.", "Forget", act));
  document.body.replaceChildren(row);
});
afterEach(() => { dialog()?.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")?.click(); document.body.replaceChildren(); });

it("asks in a centered modal and leaves the sidebar row as it was", () => {
  const before = row.innerHTML;
  show();
  expect(dialog()?.open).toBe(true);
  expect(dialog()!.querySelector("h2")!.textContent).toBe("Forget Masson.nyc?");
  expect(dialog()!.textContent).toContain("Its folder stays and its Library is deleted.");
  expect(row.innerHTML).toBe(before);
  expect(document.activeElement).toBe(dialog()!.querySelector(".confirm-dialog-cancel"));
  expect(act).not.toHaveBeenCalled();
});

it("Cancel and Escape close it without forgetting and give focus back to the trash", () => {
  const trash = show();
  dialog()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(trash);

  show();
  dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(trash);
  expect(act).not.toHaveBeenCalled();
});

it("focus returns to the redrawn trash button when the sidebar re-rendered meanwhile", () => {
  show();
  const redrawn = trashDialogButton("remove:p1", "Remove Masson.nyc", "Forget Masson.nyc?", "", "Forget", act);
  row.replaceChildren("Masson.nyc", redrawn);
  dialog()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
  expect(document.activeElement).toBe(redrawn);
});

it("Forget acts exactly once", () => {
  show();
  const yes = dialog()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!;
  expect(yes.textContent).toBe("Forget");
  yes.click();
  yes.click();
  expect(act).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
});

it("a second press while it is open asks only once", () => {
  show();
  row.querySelector<HTMLButtonElement>("button")!.click();
  expect(document.querySelectorAll("dialog.confirm-dialog")).toHaveLength(1);
});

it("the close button and a press outside the card answer no; a drag out of the card doesn't", () => {
  show();
  dialog()!.querySelector<HTMLButtonElement>(".dialog-x")!.click();
  expect(dialog()).toBeNull();

  show();
  dialog()!.querySelector("p")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  dialog()!.click();
  expect(dialog()?.open).toBe(true);

  dialog()!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  dialog()!.querySelector("p")!.dispatchEvent(new Event("pointerup", { bubbles: true }));
  dialog()!.click();
  expect(dialog()?.open, "a press outside released over the card").toBe(true);

  dialog()!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  dialog()!.dispatchEvent(new Event("pointerup", { bubbles: true }));
  dialog()!.click();
  expect(dialog()).toBeNull();
  expect(act).not.toHaveBeenCalled();
});

it("describes the consequences to a screen reader, and asks again after its dialog was taken off the page", () => {
  show();
  expect(document.getElementById(dialog()!.getAttribute("aria-describedby")!)!.textContent).toBe("Its folder stays and its Library is deleted.");
  dialog()!.remove();
  show();
  expect(dialog()?.open).toBe(true);
});
