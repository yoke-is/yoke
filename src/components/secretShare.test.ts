// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type OpenSecretShare = typeof import("./secretShare").openSecretShare;
type Link = NonNullable<Parameters<OpenSecretShare>[0]["link"]>;
type Visibility = Link["visibility"];

const item = {
  title: "Keyboard navigation",
  textBlock: "The selected task needs an Escape key path.",
  headers: "# Keyboard navigation\n## Acceptance",
};
const url = "https://yoke.is/shared/test-task";
const clipboard = vi.fn(async (_text: string) => {});
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function service() {
  return {
    createLink: vi.fn(async (visibility: Visibility, _signal: AbortSignal) => ({ url, visibility })),
    setVisibility: vi.fn(async (link: Link, visibility: Visibility, _signal: AbortSignal) => ({ ...link, visibility })),
    emailLink: vi.fn(async (_link: Link, _recipient: string, _signal: AbortSignal) => {}),
    revokeLink: vi.fn(async (_link: Link, _signal: AbortSignal) => {}),
  };
}

function button(dialog: HTMLDialogElement, label: string): HTMLButtonElement {
  const match = [...dialog.querySelectorAll("button")]
    .find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
  expect(match, label).toBeDefined();
  return match!;
}

function visibility(dialog: HTMLDialogElement): HTMLSelectElement {
  const select = dialog.querySelector("select");
  expect(select).not.toBeNull();
  return select!;
}

function choose(dialog: HTMLDialogElement, value: Visibility) {
  const select = visibility(dialog);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

let open: OpenSecretShare;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  clipboard.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
  const { observeStop } = await import("../stopSignal");
  observeStop(false);
  ({ openSecretShare: open } = await import("./secretShare"));
});

afterEach(() => {
  for (const dialog of document.querySelectorAll("dialog")) {
    if (dialog.open) dialog.close();
  }
  document.body.replaceChildren();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
});

it("says only the owner can open a members-only link when the project's links are apart from its members", () => {
  const optionText = (dialog: HTMLDialogElement) =>
    visibility(dialog).querySelector<HTMLOptionElement>('option[value="members"]')!.textContent;
  const shared = open({ ...item, link: { url, visibility: "members" } }, service());
  expect(optionText(shared)).toBe("Project members");
  expect(shared.textContent).toContain("Only signed-in project members can open this item.");
  shared.close();

  const apart = open({ ...item, link: { url, visibility: "members" }, membersApart: true }, service());
  expect(optionText(apart)).toBe("Only you");
  expect(apart.textContent).not.toContain("Only signed-in project members");
  expect(apart.textContent).toContain("Only you can open this item.");
  expect(apart.textContent).toContain("share the project again");
});

it("remembers a draft choice without publishing and uses each existing link's own visibility", async () => {
  const actions = service();
  const draft = open(item, actions);
  expect(visibility(draft).value).toBe("anyone");
  choose(draft, "members");
  expect(visibility(draft).value).toBe("members");
  expect(actions.createLink).not.toHaveBeenCalled();
  expect(actions.setVisibility).not.toHaveBeenCalled();
  expect(actions.emailLink).not.toHaveBeenCalled();
  expect(actions.revokeLink).not.toHaveBeenCalled();
  button(draft, "Close").click();

  // Reopening the module also checks the preference survives a renderer reload.
  vi.resetModules();
  const { observeStop } = await import("../stopSignal");
  observeStop(false);
  const { openSecretShare } = await import("./secretShare");
  const existing = openSecretShare({ ...item, link: { url, visibility: "anyone" } }, actions);
  expect(visibility(existing).value).toBe("anyone");
  button(existing, "Close").click();

  const another = openSecretShare({ ...item, title: "Another task" }, actions);
  expect(visibility(another).value).toBe("members");
  expect(actions.createLink).not.toHaveBeenCalled();
  expect(actions.setVisibility).not.toHaveBeenCalled();
  button(another, "Create link").click();
  await vi.waitFor(() => expect(button(another, "Copied").disabled).toBe(false));
  expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("members", expect.any(AbortSignal));
});

it("restores the confirmed visibility after a failed change and keeps the default", async () => {
  const actions = service();
  const link: Link = { url, visibility: "members" };
  const draft = open(item, actions);
  choose(draft, "members");
  button(draft, "Close").click();
  actions.setVisibility.mockRejectedValueOnce(new Error("Relay unavailable"));

  const dialog = open({ ...item, link }, actions);
  choose(dialog, "anyone");
  await vi.waitFor(() => expect(dialog.textContent).toMatch(/couldn.t change link visibility/i));
  expect(actions.setVisibility).toHaveBeenCalledExactlyOnceWith(link, "anyone", expect.any(AbortSignal));
  expect(visibility(dialog).value).toBe("members");
  expect(button(dialog, "Copy link").disabled).toBe(true);
  expect(button(dialog, "Revoke link").disabled).toBe(false);
  button(dialog, "Close").click();

  const another = open({ ...item, title: "Another task" }, actions);
  expect(visibility(another).value).toBe("members");
});

it("remembers a successful visibility change without creating a new link", async () => {
  const actions = service();
  const link: Link = { url, visibility: "anyone" };
  const dialog = open({ ...item, link }, actions);
  choose(dialog, "members");
  await vi.waitFor(() => {
    expect(actions.setVisibility).toHaveBeenCalledExactlyOnceWith(link, "members", expect.any(AbortSignal));
    expect(visibility(dialog).disabled).toBe(false);
    expect(visibility(dialog).value).toBe("members");
  });
  button(dialog, "Close").click();

  const another = open({ ...item, title: "Another task" }, actions);
  expect(visibility(another).value).toBe("members");
  expect(actions.createLink).not.toHaveBeenCalled();
});

it("does not let an older confirmed change replace a newer default", async () => {
  const olderActions = service();
  let confirmOlder!: (link: Link) => void;
  olderActions.setVisibility.mockImplementationOnce(() => new Promise(resolve => { confirmOlder = resolve; }));
  const older = open({ ...item, link: { url, visibility: "anyone" } }, olderActions);
  choose(older, "members");
  button(older, "Close").click();

  const newer = open({ ...item, link: { url: `${url}-newer`, visibility: "members" } }, service());
  choose(newer, "anyone");
  await vi.waitFor(() => expect(visibility(newer).value).toBe("anyone"));
  button(newer, "Close").click();

  confirmOlder({ url, visibility: "members" });
  await Promise.resolve();
  const draft = open(item, service());
  expect(visibility(draft).value).toBe("anyone");
});

it("copies only the selected link, text block or headers for the chosen action", async () => {
  const actions = service();
  const dialog = open({ ...item, link: { url, visibility: "members" } }, actions);
  const copies = [
    ["Copy link", url],
    ["Copy text block", item.textBlock],
    ["Copy headers", item.headers],
  ] as const;

  for (const [index, [label, text]] of copies.entries()) {
    await vi.waitFor(() => expect(button(dialog, label).disabled).toBe(false));
    button(dialog, label).click();
    await vi.waitFor(() => expect(clipboard).toHaveBeenNthCalledWith(index + 1, text));
  }
  expect(clipboard).toHaveBeenCalledTimes(copies.length);
  expect(actions.createLink).not.toHaveBeenCalled();
  expect(actions.setVisibility).not.toHaveBeenCalled();
  expect(actions.emailLink).not.toHaveBeenCalled();
  expect(actions.revokeLink).not.toHaveBeenCalled();
});

it("previews exactly what each copy option copies, collapsed until opened", async () => {
  const dialog = open({ ...item, link: { url, visibility: "anyone" } }, service());
  const previews = [...dialog.querySelectorAll<HTMLDetailsElement>("details")];
  expect(previews.map(d => d.querySelector("summary")?.textContent?.trim())).toEqual(["Share text block", "Copy all headers"]);
  expect(previews.map(d => d.open)).toEqual([false, false]);
  expect(previews.map(d => d.querySelector("pre")?.textContent)).toEqual([item.textBlock, item.headers]);
  // A long preview scrolls, so a keyboard can reach it and a screen reader names it.
  expect(previews.map(d => {
    const pre = d.querySelector("pre")!;
    return [pre.getAttribute("role"), pre.tabIndex, pre.getAttribute("aria-label")];
  })).toEqual([["region", 0, "Share text block preview"], ["region", 0, "Copy all headers preview"]]);
});

it.each([
  ["headers", { headers: "" }, 1, "No headers in this item.", "Copy headers"],
  ["text", { textBlock: "" }, 0, "No text in this item.", "Copy text block"],
] as const)("says there is nothing to copy when the item has no %s", (_kind, empty, index, note, label) => {
  const dialog = open({ ...item, ...empty }, service());
  const row = [...dialog.querySelectorAll("details")][index];
  expect(row.querySelector("pre")).toBeNull();
  expect(row.textContent).toContain(note);
  expect(button(dialog, label).disabled).toBe(true);
});

it("offers only the link when the item has no text block or headers", () => {
  const dialog = open({ title: "An epic" }, service());
  expect(dialog.querySelector("details")).toBeNull();
  expect(dialog.textContent).not.toContain("Share text block");
  expect(dialog.textContent).not.toContain("Copy all headers");
  const labels = [...dialog.querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? b.textContent?.trim());
  expect(labels).toContain("Create link");
  expect(labels).not.toContain("Copy text block");
  expect(labels).not.toContain("Copy headers");
});

it("sends the current link and revokes it only after confirmation", async () => {
  const actions = service();
  const link: Link = { url, visibility: "members" };
  const dialog = open({ ...item, link }, actions);
  const recipient = dialog.querySelector<HTMLInputElement>('input[type="email"]')!;
  expect(recipient).not.toBeNull();
  recipient.value = "reader@example.test";
  recipient.dispatchEvent(new Event("input", { bubbles: true }));
  expect(actions.emailLink).not.toHaveBeenCalled();
  button(dialog, "Send link").click();
  await vi.waitFor(() => expect(actions.emailLink).toHaveBeenCalledExactlyOnceWith(link, "reader@example.test", expect.any(AbortSignal)));
  await vi.waitFor(() => expect(button(dialog, "Revoke link").disabled).toBe(false));
  expect(actions.revokeLink).not.toHaveBeenCalled();
  button(dialog, "Revoke link").click();
  expect(actions.revokeLink).not.toHaveBeenCalled();
  const confirmation = dialog.querySelector('dialog[open][aria-label="Revoke this link?"]');
  expect(confirmation?.textContent).toContain("Anyone who has it loses access.");
  button(dialog, "Cancel").click();
  expect(dialog.querySelector("dialog[open]")).toBeNull();
  expect(actions.revokeLink).not.toHaveBeenCalled();
  button(dialog, "Revoke link").click();
  button(dialog, "Revoke").click();
  await vi.waitFor(() => expect(actions.revokeLink).toHaveBeenCalledExactlyOnceWith(link, expect.any(AbortSignal)));
  await vi.waitFor(() => expect(button(dialog, "Create link").disabled).toBe(false));
  expect(document.activeElement).toBe(button(dialog, "Create link"));
  expect(actions.createLink).not.toHaveBeenCalled();
});

it("restores keyboard focus after an action temporarily disables its control", async () => {
  const dialog = open(item, service());
  const create = button(dialog, "Create link");
  create.focus();
  create.click();
  expect(create.disabled).toBe(true);
  // Browsers blur the active control when it becomes disabled.
  document.body.tabIndex = -1;
  document.body.focus();
  document.body.removeAttribute("tabindex");
  expect(document.activeElement).toBe(document.body);
  await vi.waitFor(() => expect(button(dialog, "Copied").disabled).toBe(false));
  expect(document.activeElement).toBe(create);
});

it("closes on Stop without exposing a link from an in-flight request", async () => {
  const actions = service();
  let finish!: (link: Link) => void;
  actions.createLink.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { stopped } = await import("../stopSignal");
  const dialog = open(item, actions);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("anyone", expect.any(AbortSignal)));
  const signal = actions.createLink.mock.calls[0][1];
  expect(signal.aborted).toBe(false);

  stopped();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(signal.aborted).toBe(true);
  finish({ url, visibility: "anyone" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(clipboard).not.toHaveBeenCalled();
  expect(actions.emailLink).not.toHaveBeenCalled();
});

it("opened to create, makes the link at once and hands its address on to be copied", async () => {
  const actions = service();
  const made = vi.fn();
  let copy!: (copied: boolean) => void;
  const dialog = open(item, actions, { create: true, made, copied: new Promise<boolean>((resolve) => { copy = resolve; }) });
  expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("anyone", expect.any(AbortSignal));
  expect(button(dialog, "Create link").disabled).toBe(true);
  await vi.waitFor(() => expect(made).toHaveBeenCalledWith(url));
  expect(made).toHaveBeenCalledOnce();
  expect((dialog.querySelector('input[type="url"]') as HTMLInputElement).value).toBe(url);
  copy(true);
  await vi.waitFor(() => expect(button(dialog, "Copied").classList.contains("copied")).toBe(true));
  expect(dialog.querySelector('[role="status"]')!.textContent).toBe("");
});

it("opened to create with a link already made, copies that one and makes none", async () => {
  const actions = service();
  const made = vi.fn();
  const dialog = open({ ...item, link: { url, visibility: "members" } }, actions, { create: true, made, copied: Promise.resolve(false) });
  expect(made).toHaveBeenCalledExactlyOnceWith(url);
  expect(actions.createLink).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Couldn't copy the link. Press Copy link."));
  expect(button(dialog, "Copy link").classList.contains("copied")).toBe(false);
});

it("opened to create while everything is stopped, makes no link and says why", async () => {
  const { stopped } = await import("../stopSignal");
  stopped();
  const actions = service();
  const made = vi.fn();
  const dialog = open(item, actions, { create: true, made });
  await vi.waitFor(() => expect(made).toHaveBeenCalledExactlyOnceWith(null));
  expect(actions.createLink).not.toHaveBeenCalled();
  expect(dialog.querySelector('[role="status"]')!.textContent).not.toBe("");
});

it("shows a green check on Copy link for a few seconds instead of a notice", async () => {
  const dialog = open({ ...item, link: { url, visibility: "anyone" } }, service());
  const { LINK_COPIED_MS } = await import("./copyButton");
  vi.useFakeTimers();
  try {
    button(dialog, "Copy link").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(url);
    expect(button(dialog, "Copied").classList.contains("copied")).toBe(true);
    expect(dialog.querySelector('[role="status"]')!.textContent).toBe("");
    await vi.advanceTimersByTimeAsync(LINK_COPIED_MS);
    expect(button(dialog, "Copy link").classList.contains("copied")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("hands on no address when Stop closes it while it makes the link", async () => {
  const actions = service();
  let finish!: (link: Link) => void;
  actions.createLink.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const made = vi.fn();
  const { stopped } = await import("../stopSignal");
  const dialog = open(item, actions, { create: true, made, copied: Promise.resolve(false) });
  expect(actions.createLink).toHaveBeenCalledOnce();
  stopped();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  finish({ url, visibility: "anyone" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(made.mock.calls).toEqual([[null]]);
});

it("says so when Create link makes the link but can't copy it", async () => {
  clipboard.mockRejectedValueOnce(new Error("Not allowed"));
  const dialog = open(item, service());
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Link created. Couldn't copy it: press Copy link."));
  expect(button(dialog, "Copy link").classList.contains("copied")).toBe(false);
});

it("offers a preview switch, off by default, only when the item's link can show one", async () => {
  const toggle = (dialog: HTMLDialogElement) => dialog.querySelector<HTMLInputElement>('input[role="switch"]');
  const plain = open({ ...item, link: { url, visibility: "anyone" } }, service());
  expect(toggle(plain), "a task's link has no preview").toBeNull();
  plain.close();

  const actions = { ...service(), setPreview: vi.fn(async (link: Link, on: boolean, _signal: AbortSignal) => ({ ...link, preview: on })) };
  const unmade = open(item, actions);
  expect(toggle(unmade)!.checked).toBe(false);
  expect(toggle(unmade)!.disabled, "nothing to preview before the link exists").toBe(true);
  unmade.close();

  const dialog = open({ ...item, link: { url, visibility: "members" } }, actions);
  const control = toggle(dialog)!;
  expect(control.checked).toBe(false);
  expect(control.disabled).toBe(false);
  expect(dialog.textContent).toContain("Show a preview when pasted");
  expect(dialog.textContent).toContain("Nothing of this item is sent unencrypted.");
  expect(actions.setPreview).not.toHaveBeenCalled();

  control.checked = true;
  control.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(dialog.textContent).toContain("Preview on."));
  expect(actions.setPreview).toHaveBeenCalledExactlyOnceWith({ url, visibility: "members" }, true, expect.any(AbortSignal));
  expect(control.checked).toBe(true);
  expect(dialog.textContent).toContain("Yoke's server keeps them unencrypted, and anyone who sees the link can read them");

  control.checked = false;
  control.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(dialog.textContent).toContain("Preview off."));
  expect(actions.setPreview).toHaveBeenLastCalledWith({ url, visibility: "members", preview: true }, false, expect.any(AbortSignal));
  expect(control.checked).toBe(false);
});

it("says a preview change the Mac couldn't confirm may have gone through", async () => {
  const actions = { ...service(), setPreview: vi.fn(async () => { throw new Error("lost"); }) };
  const dialog = open({ ...item, link: { url, visibility: "anyone" } }, actions);
  const control = dialog.querySelector<HTMLInputElement>('input[role="switch"]')!;
  control.checked = true;
  control.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(dialog.textContent).toContain("Couldn't turn on the preview."));
  expect(control.checked).toBe(true);
  expect(dialog.textContent).toContain("The preview change is unconfirmed.");
  // A reopened dialog reads the same from the Mac's saved link.
  dialog.close();
  const reopened = open({ ...item, link: { url, visibility: "anyone", preview: true, preview_unconfirmed: true } }, actions);
  expect(reopened.querySelector<HTMLInputElement>('input[role="switch"]')!.checked).toBe(true);
  expect(reopened.textContent).toContain("The preview change is unconfirmed.");
});
