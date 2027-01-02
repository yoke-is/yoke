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
    createLink: vi.fn(async (visibility: Visibility, hide: boolean, _signal: AbortSignal): Promise<Link> => ({ url, visibility, hide })),
    setVisibility: vi.fn(async (link: Link, visibility: Visibility, hide: boolean, _signal: AbortSignal): Promise<Link> => ({ ...link, visibility, hide })),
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

it.each(["Close", "Escape"])("gives the keyboard back on %s to the button a redraw put in place of the one that opened it", async (how) => {
  const { focusKeyed } = await import("../dom");
  const draw = () => {
    const control = focusKeyed(document.createElement("button"), "task-secret-link:p:t-1");
    document.querySelector("main")!.replaceChildren(control);
    return control;
  };
  document.body.append(document.createElement("main"));
  const from = draw();
  from.focus();
  const dialog = open(item, service(), { from });
  button(dialog, "Close").focus();
  const redrawn = draw();
  if (how === "Close") button(dialog, "Close").click();
  else dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog.isConnected).toBe(false);
  expect(document.activeElement).toBe(redrawn);
});

it("remembers a draft choice without publishing and uses each existing link's own visibility", async () => {
  const actions = service();
  const draft = open(item, actions);
  expect(visibility(draft).value, "a new link is for project members until the person says otherwise").toBe("members");
  choose(draft, "anyone");
  expect(visibility(draft).value).toBe("anyone");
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
  const existing = openSecretShare({ ...item, link: { url, visibility: "members" } }, actions);
  expect(visibility(existing).value).toBe("members");
  button(existing, "Close").click();

  const another = openSecretShare({ ...item, title: "Another task" }, actions);
  expect(visibility(another).value).toBe("anyone");
  expect(actions.createLink).not.toHaveBeenCalled();
  expect(actions.setVisibility).not.toHaveBeenCalled();
  button(another, "Create link").click();
  await vi.waitFor(() => expect(button(another, "Copied").disabled).toBe(false));
  expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("anyone", true, expect.any(AbortSignal));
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
  expect(actions.setVisibility).toHaveBeenCalledExactlyOnceWith(link, "anyone", true, expect.any(AbortSignal));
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
    expect(actions.setVisibility).toHaveBeenCalledExactlyOnceWith(link, "members", true, expect.any(AbortSignal));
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

it("says there is nothing to copy when the item has no text", () => {
  const dialog = open({ ...item, textBlock: "" }, service());
  const row = dialog.querySelector("details")!;
  expect(row.querySelector("pre")).toBeNull();
  expect(row.textContent).toContain("No text in this item.");
  expect(button(dialog, "Copy text block").disabled).toBe(true);
});

it("has no headers row when the item has no headers", () => {
  const dialog = open({ ...item, headers: "" }, service());
  expect([...dialog.querySelectorAll("summary")].map((s) => s.textContent?.trim())).toEqual(["Share text block"]);
  expect(dialog.querySelector('button[aria-label="Copy headers"]')).toBeNull();
  expect(dialog.textContent).not.toContain("headers");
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
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("members", true, expect.any(AbortSignal)));
  const signal = actions.createLink.mock.calls[0][2];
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

it.each([
  [{ name: true, messages: 3 }, "This thread's name and 3 of its messages are private, for chosen people only.", "will include them."],
  [{ name: false, messages: 2 }, "2 messages in this thread are private, for chosen people only.", "will include them."],
  [{ name: false, messages: 1 }, "1 message in this thread is private, for chosen people only.", "will include it."],
  [{ name: true, messages: 0 }, "This thread's name is private, for chosen people only.", "will include it."],
  ["unread" as const, "Yoke couldn't check whether anything in this thread is private.", "will include it if so."],
])("says what of a thread is private (%j), before its link is made and before a change makes another", async (held, what, goes) => {
  const dialog = open({ ...item, thread: true, private: held }, service());
  expect(dialog.textContent).toContain(`${what} The link ${goes}`);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain(`${what} Any new link made here, as when you open it to anyone or change Hide sensitive data, ${goes}`));
});

it("opened to create, makes the link at once and hands its address on to be copied", async () => {
  const actions = service();
  const made = vi.fn();
  let copy!: (copied: boolean) => void;
  const dialog = open(item, actions, { create: true, made, copied: new Promise<boolean>((resolve) => { copy = resolve; }) });
  expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("members", true, expect.any(AbortSignal));
  expect(button(dialog, "Create link").disabled).toBe(true);
  // It says it is making the link while it does, as pressing Create link does.
  expect(dialog.querySelector("span.secret-share-muted")!.textContent).toBe("Making the link…");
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

it("says why the Mac couldn't make the link, opened to create and from Create link, and keeps Create link to try again", async () => {
  const actions = service();
  const why = "Sign in to Yoke again, then try once more.";
  actions.createLink.mockRejectedValue({ kind: "failed", message: why });
  const status = (dialog: HTMLDialogElement) => dialog.querySelector('[role="status"]')!.textContent;
  const made = vi.fn();
  const dialog = open(item, actions, { create: true, made });
  await vi.waitFor(() => expect(status(dialog)).toBe(why));
  expect(made).toHaveBeenCalledExactlyOnceWith(null);
  const create = button(dialog, "Create link");
  expect(create.disabled).toBe(false);
  create.click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(status(dialog)).toBe(why));
  expect(dialog.textContent).toContain("No link yet");
});

it.each([
  ["a script error", new TypeError("Failed to fetch at app.ts:163")],
  ["a bare string", "item_share_create failed"],
  ["no kind", { message: "Sign in again." }],
  ["an empty reason", { kind: "failed", message: "  " }],
  ["a reason too long for the status line", { kind: "failed", message: "x".repeat(301) }],
])("keeps its own words when what failed is %s", async (_case, failure) => {
  const actions = service();
  actions.createLink.mockRejectedValue(failure);
  const dialog = open(item, actions);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Couldn't create the link."));
});

it("says why the Mac couldn't revoke a link", async () => {
  const actions = service();
  const why = "Yoke can't reach the sharing service. Check your connection, then try again.";
  actions.revokeLink.mockRejectedValue({ kind: "failed", message: why });
  const dialog = open({ ...item, link: { url, visibility: "members" } }, actions);
  button(dialog, "Revoke link").click();
  button(dialog, "Revoke").click();
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe(why));
});

it("says so when Create link makes the link but can't copy it", async () => {
  clipboard.mockRejectedValueOnce(new Error("Not allowed"));
  const dialog = open(item, service());
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Link created. Couldn't copy it: press Copy link."));
  expect(button(dialog, "Copy link").classList.contains("copied")).toBe(false);
});

function linkRow(dialog: HTMLDialogElement) {
  const address = dialog.querySelector<HTMLInputElement>('input[aria-label="Secret link"]')!;
  const note = address.nextElementSibling as HTMLElement;
  return { address, note, says: () => (note.hidden ? "" : note.textContent) };
}

it.each(["made", "refused"] as const)("says the link is being made while Create link works, until it is %s", async (outcome) => {
  const actions = service();
  let settle!: (link: Link) => void;
  let refuse!: (error: unknown) => void;
  actions.createLink.mockImplementationOnce(() => new Promise<Link>((resolve, reject) => { settle = resolve; refuse = reject; }));
  const dialog = open(item, actions);
  const row = linkRow(dialog);
  expect(row.says()).toBe("No link yet");
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledTimes(1));
  expect(row.says()).toBe("Making the link…");
  expect(row.address.hidden).toBe(true);
  if (outcome === "made") {
    settle({ url, visibility: "anyone", hide: true });
    await vi.waitFor(() => expect(row.says()).toBe(""));
    expect(row.address.value).toBe(url);
    expect(row.address.hidden).toBe(false);
  } else {
    refuse(new Error("Relay unavailable"));
    await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Couldn't create the link."));
    expect(row.says()).toBe("No link yet");
  }
});

it("shows the new link as soon as it exists, while copying it still waits", async () => {
  clipboard.mockImplementationOnce(() => new Promise<void>(() => {}));
  const dialog = open(item, service());
  const row = linkRow(dialog);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(clipboard).toHaveBeenCalledExactlyOnceWith(url));
  await vi.waitFor(() => expect(row.address.value).toBe(url));
  expect(row.says()).toBe("");
  expect(row.address.hidden).toBe(false);
});

it.each(["sealed again", "refused"] as const)("says the link is being updated while a visibility change seals it again, until it is %s", async (outcome) => {
  const actions = service();
  let settle!: (link: Link) => void;
  let refuse!: (error: unknown) => void;
  actions.setVisibility.mockImplementationOnce(() => new Promise<Link>((resolve, reject) => { settle = resolve; refuse = reject; }));
  const dialog = open({ ...item, link: { url, visibility: "members" } }, actions);
  const row = linkRow(dialog);
  expect(row.says()).toBe("");
  choose(dialog, "anyone");
  await vi.waitFor(() => expect(actions.setVisibility).toHaveBeenCalledTimes(1));
  expect(row.says()).toBe("Updating the link…");
  expect(row.address.hidden).toBe(true);
  if (outcome === "sealed again") {
    settle({ url, visibility: "anyone", hide: true });
    await vi.waitFor(() => expect(row.says()).toBe(""));
    expect(row.address.hidden).toBe(false);
  } else {
    refuse(new Error("Relay unavailable"));
    await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).toBe("Couldn't change link visibility."));
    expect(row.says(), "neither the in-flight words nor No link yet: the link exists, unconfirmed").toBe("");
    expect(row.address.hidden).toBe(true);
    expect(dialog.textContent).toContain("Link visibility is unconfirmed.");
  }
});

function hideBox(dialog: HTMLDialogElement): HTMLInputElement | null {
  return dialog.querySelector("input.hide-sensitive-input");
}

it("offers Hide sensitive data, checked, only for anyone with the link: members get no checkbox at all", async () => {
  const actions = service();
  const dialog = open(item, actions);
  expect(hideBox(dialog)).toBeNull();
  choose(dialog, "anyone");
  expect(hideBox(dialog)?.checked).toBe(true);
  expect(dialog.textContent).toContain("It can miss some.");
  choose(dialog, "members");
  expect(hideBox(dialog)).toBeNull();
  expect(dialog.textContent).not.toContain("Hide sensitive data");
  choose(dialog, "anyone");
  hideBox(dialog)!.click();
  expect(hideBox(dialog)?.checked).toBe(false);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("anyone", false, expect.any(AbortSignal)));
  button(dialog, "Close").click();
  // The host's choice stays picked for the next link.
  expect(hideBox(open({ ...item, title: "Another task" }, service()))?.checked).toBe(false);
});

it("keeps what Hide sensitive data hides behind its ?, and Escape or a press elsewhere closes only that", () => {
  const dialog = open(item, service());
  choose(dialog, "anyone");
  const why = button(dialog, "What Hide sensitive data hides");
  const note = dialog.querySelector<HTMLElement>(".hide-sensitive-note")!;
  const shown = () => [note.hidden, why.getAttribute("aria-expanded")];
  expect(note.textContent).toBe("Hides what Yoke can recognize: emails, phone numbers, street addresses, keys, links, and the names of people in this project. It can miss some.");
  expect(hideBox(dialog)!.getAttribute("aria-describedby"), "a screen reader hears it without opening it").toBe(note.id);
  expect(shown()).toEqual([true, "false"]);
  why.click();
  expect(shown()).toEqual([false, "true"]);
  why.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
  expect(shown(), "another key leaves it").toEqual([false, "true"]);
  const escape = () => {
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    why.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(escape(), "the dialog doesn't see it").toBe(true);
  expect(shown()).toEqual([true, "false"]);
  expect(escape(), "the next one is the dialog's").toBe(false);
  why.click();
  note.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(note.hidden, "a press on the note keeps it").toBe(false);
  visibility(dialog).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(shown()).toEqual([true, "false"]);
  why.click();
  why.click();
  expect(shown(), "the ? closes it too").toEqual([true, "false"]);
  // Open when its dialog went: the next Escape is someone else's.
  why.click();
  dialog.close();
  const after = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.body.dispatchEvent(after);
  expect(after.defaultPrevented).toBe(false);
});

it("changes Hide on a link already made, and says when a message's link had to be made again", async () => {
  const actions = service();
  const link: Link = { url, visibility: "anyone", hide: true };
  const dialog = open({ ...item, link }, actions);
  hideBox(dialog)!.click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Link updated."));
  expect(actions.setVisibility).toHaveBeenCalledExactlyOnceWith(link, "anyone", false, expect.any(AbortSignal));
  expect(hideBox(dialog)?.checked).toBe(false);

  actions.setVisibility.mockImplementationOnce(async (l, visibility, hide) => ({ ...l, url: `${url}-again`, visibility, hide }));
  hideBox(dialog)!.click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Made a new link for this. The old one no longer opens."));
  expect((dialog.querySelector("input[type=url]") as HTMLInputElement).value).toBe(`${url}-again`);
  expect(hideBox(dialog)?.checked).toBe(true);
});

it("restores Hide as it was when a change to it fails", async () => {
  const actions = service();
  actions.setVisibility.mockRejectedValueOnce(new Error("Relay unavailable"));
  const dialog = open({ ...item, link: { url, visibility: "anyone", hide: true } }, actions);
  hideBox(dialog)!.click();
  await vi.waitFor(() => expect(dialog.textContent).toMatch(/couldn.t change link visibility/i));
  expect(hideBox(dialog)?.checked).toBe(true);
});

it("says a link for anyone made before Hide sensitive data still shows its text, in place of the checkbox", async () => {
  const actions = service();
  const old: Link = { url, visibility: "anyone", hide: false, made_before: true };
  const dialog = open({ ...item, link: old }, actions);
  expect(hideBox(dialog)).toBeNull();
  expect(dialog.textContent).toContain("Made before Hide sensitive data. This link still shows the original text");
  expect(button(dialog, "Revoke link").disabled).toBe(false);
  choose(dialog, "members");
  await vi.waitFor(() => expect(dialog.textContent).toContain("Visibility updated."));
  expect(dialog.textContent).not.toContain("Made before Hide sensitive data");
  // Opened to anyone again, it is made again, sealed with Hide.
  actions.setVisibility.mockImplementationOnce(async (_l, visibility, hide) => ({ url: `${url}-again`, visibility, hide }));
  choose(dialog, "anyone");
  await vi.waitFor(() => expect(dialog.textContent).toContain("Made a new link for this."));
  expect(dialog.textContent).not.toContain("Made before Hide sensitive data");
  expect(hideBox(dialog)?.checked).toBe(true);
});

const stream = { title: "Launch plan", stream: true };

it("for a live stream, locks Hide sensitive data on for anyone with the link and shows none for members", async () => {
  // A host who unticked Hide for item links still can't stream unhidden.
  localStorage.setItem("yoke.secret-share.hide", JSON.stringify({ anyone: false }));
  const actions = service();
  const dialog = open(stream, actions);
  expect(dialog.getAttribute("aria-label")).toBe("Live stream this project");
  expect(visibility(dialog).value).toBe("members");
  choose(dialog, "anyone");
  expect(hideBox(dialog)?.checked).toBe(true);
  expect(hideBox(dialog)?.disabled).toBe(true);
  choose(dialog, "members");
  expect(hideBox(dialog)).toBeNull();
  expect(dialog.textContent).toContain("Only signed-in project members can watch.");
  choose(dialog, "anyone");
  expect(hideBox(dialog)?.checked).toBe(true);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledExactlyOnceWith("anyone", true, expect.any(AbortSignal)));
});

it("keeps the Hide picked for item links when a live stream is opened to anyone, before and after it is made", async () => {
  const itemHide = () => {
    const dialog = open(item, service());
    choose(dialog, "anyone");
    const checked = hideBox(dialog)?.checked;
    dialog.close();
    return checked;
  };
  localStorage.setItem("yoke.secret-share.hide", JSON.stringify({ anyone: false }));

  const draft = open(stream, service());
  choose(draft, "anyone");
  expect(hideBox(draft)?.checked).toBe(true);
  draft.close();
  expect(itemHide(), "after choosing for a new stream").toBe(false);

  localStorage.setItem("yoke.secret-share.hide", JSON.stringify({ anyone: false }));
  localStorage.removeItem("yoke.secret-share.visibility.chosen");
  const actions = service();
  const made = open({ ...stream, link: { url, visibility: "members", hide: true } }, actions);
  choose(made, "anyone");
  await vi.waitFor(() => expect(made.textContent).toContain("Visibility updated."));
  expect(actions.setVisibility.mock.calls[0]!.slice(1, 3)).toEqual(["anyone", true]);
  made.close();
  expect(itemHide(), "after changing a stream already made").toBe(false);
});

it("for a live stream, makes a members stream with no Hide and never offers to open it to anyone", async () => {
  const actions = service();
  const dialog = open(stream, actions);
  button(dialog, "Create link").click();
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledOnce());
  expect(actions.createLink.mock.calls[0][0]).toBe("members");
  await vi.waitFor(() => expect(visibility(dialog).querySelector<HTMLOptionElement>('option[value="anyone"]')!.disabled).toBe(true));
  expect(dialog.textContent).toContain("stop this live stream and start a new one");
});

it("for a live stream, says Only you when the project's links are apart from its members", () => {
  const dialog = open({ ...stream, membersApart: true, link: { url, visibility: "members", hide: false } }, service());
  expect(visibility(dialog).querySelector('option[value="members"]')!.textContent).toBe("Only you");
  expect(dialog.textContent).toContain("Only you can watch.");
});

it("stops a live stream only after confirmation, and says Stopping… until the server confirms", async () => {
  const actions = service();
  actions.revokeLink.mockRejectedValueOnce(new Error("still stopping"));
  const dialog = open({ ...stream, link: { url, visibility: "anyone", hide: true } }, actions);
  button(dialog, "Stop live stream").click();
  const confirmation = dialog.querySelector('dialog[open][aria-label="Stop this live stream?"]');
  expect(confirmation?.textContent).toContain("Everyone watching loses it");
  expect(actions.revokeLink).not.toHaveBeenCalled();
  button(dialog, "Stop").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Stopping…"));
  expect(dialog.querySelector<HTMLInputElement>('input[aria-label="Secret link"]')!.hidden).toBe(true);
  button(dialog, "Stop live stream").click();
  button(dialog, "Stop").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Live stream stopped."));
  expect(actions.revokeLink).toHaveBeenCalledTimes(2);
});

it("remembers who can watch a live stream apart from who can open an item's link, also after a restart", async () => {
  const started = async (target: typeof item | typeof stream) => {
    vi.resetModules();
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    ({ openSecretShare: open } = await import("./secretShare"));
    const dialog = open(target, service());
    const value = visibility(dialog).value;
    dialog.close();
    return value;
  };
  const message = open(item, service());
  choose(message, "anyone");
  message.close();
  expect(await started(stream), "one message for anyone doesn't open the whole project").toBe("members");
  expect(await started(item)).toBe("anyone");

  const live = open(stream, service());
  choose(live, "anyone");
  live.close();
  expect(await started(stream), "the stream's own choice stays picked").toBe("anyone");
  const back = open(item, service());
  choose(back, "members");
  back.close();
  expect(await started(stream)).toBe("anyone");
  expect(await started(item)).toBe("members");
});

it("starts the next stream at its own choice once one is stopped", async () => {
  localStorage.setItem("yoke.secret-share.visibility.chosen", "anyone");
  const dialog = open({ ...stream, link: { url, visibility: "anyone", hide: true } }, service());
  button(dialog, "Stop live stream").click();
  button(dialog, "Stop").click();
  await vi.waitFor(() => expect(dialog.textContent).toContain("Live stream stopped."));
  expect(visibility(dialog).value).toBe("members");
});

it("starts the next stream at project members after a switch to them failed and it was stopped", async () => {
  const first = open(stream, service());
  choose(first, "anyone");
  first.close();
  const actions = service();
  actions.setVisibility.mockRejectedValueOnce(new Error("Relay unavailable"));
  const live = open({ ...stream, link: { url, visibility: "anyone", hide: true } }, actions);
  choose(live, "members");
  await vi.waitFor(() => expect(live.textContent).toContain("Who can watch is unconfirmed."));
  button(live, "Stop live stream").click();
  button(live, "Stop").click();
  await vi.waitFor(() => expect(live.textContent).toContain("Live stream stopped."));
  expect(visibility(live).value).toBe("members");
  live.close();
  expect(visibility(open(stream, service())).value).toBe("members");
});

it("starts the next stream at project members after a switch to them was refused while everything is stopped", async () => {
  const first = open(stream, service());
  choose(first, "anyone");
  first.close();
  const { observeStop } = await import("../stopSignal");
  observeStop(true);
  const actions = service();
  const live = open({ ...stream, link: { url, visibility: "anyone", hide: true } }, actions);
  choose(live, "members");
  expect(actions.setVisibility).not.toHaveBeenCalled();
  expect(visibility(live).value, "the running stream is still open to anyone").toBe("anyone");
  button(live, "Stop live stream").click();
  button(live, "Stop").click();
  await vi.waitFor(() => expect(live.textContent).toContain("Live stream stopped."));
  expect(visibility(live).value).toBe("members");
});

it("keeps the choice for the next stream when a switch to anyone, or an item's switch to members, fails", async () => {
  const failing = () => {
    const actions = service();
    actions.setVisibility.mockRejectedValueOnce(new Error("Relay unavailable"));
    return actions;
  };
  const live = open({ ...stream, link: { url, visibility: "members", hide: true } }, failing());
  choose(live, "anyone");
  await vi.waitFor(() => expect(live.textContent).toContain("Who can watch is unconfirmed."));
  live.close();
  expect(visibility(open(stream, service())).value).toBe("members");

  for (const target of [stream, item]) {
    const draft = open(target, service());
    choose(draft, "anyone");
    draft.close();
  }
  const message = open({ ...item, link: { url, visibility: "anyone" } }, failing());
  choose(message, "members");
  await vi.waitFor(() => expect(message.textContent).toContain("Link visibility is unconfirmed."));
  message.close();
  expect(visibility(open(item, service())).value).toBe("anyone");
  expect(visibility(open(stream, service())).value, "an item's switch leaves the stream's choice").toBe("anyone");
});

it("keeps a stream's choice confirmed after a newer choice for an item's link", async () => {
  const actions = service();
  let confirm!: (link: Link) => void;
  actions.setVisibility.mockImplementationOnce(() => new Promise<Link>((resolve) => { confirm = resolve; }));
  const link: Link = { url, visibility: "members", hide: true };
  const live = open({ ...stream, link }, actions);
  choose(live, "anyone");
  await vi.waitFor(() => expect(actions.setVisibility).toHaveBeenCalledOnce());
  const message = open(item, service());
  choose(message, "anyone");
  choose(message, "members");
  confirm({ ...link, visibility: "anyone" });
  await vi.waitFor(() => expect(live.textContent).toContain("Visibility updated."));
  expect(visibility(open(stream, service())).value).toBe("anyone");
  expect(visibility(open(item, service())).value).toBe("members");
});

it("remembers who can watch when an unconfirmed choice is made again", async () => {
  const first = open(stream, service());
  choose(first, "anyone");
  first.close();
  const live = open({ ...stream, link: { url, visibility: "members", hide: true, pending: "visibility" } }, service());
  choose(live, "members");
  await vi.waitFor(() => expect(live.textContent).toContain("Link updated."));
  live.close();
  expect(visibility(open(stream, service())).value).toBe("members");
});

it("starts again at project members when only the older default was saved", () => {
  localStorage.setItem("yoke.secret-share.visibility", "anyone");
  expect(visibility(open(item, service())).value).toBe("members");
});

it("keeps project members for the next link when only Hide changes on a link for anyone", async () => {
  const actions = service();
  const dialog = open({ ...item, link: { url, visibility: "anyone", hide: true } }, actions);
  dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent).not.toBe(""));
  expect(actions.setVisibility).toHaveBeenCalledOnce();
  button(dialog, "Close").click();
  expect(visibility(open(item, service())).value).toBe("members");
});

/** A service that gives the address first, and sends the item when `settle` says. */
function addressFirst() {
  let settle!: (link: Link) => void;
  let refuse!: (error: unknown) => void;
  const actions = {
    ...service(),
    addressLink: vi.fn(async (visibility: Visibility, hide: boolean, _signal: AbortSignal): Promise<Link> => ({ url, visibility, hide, sending: true })),
  };
  actions.createLink.mockImplementation(() => new Promise<Link>((resolve, reject) => { settle = resolve; refuse = reject; }));
  return { actions, settle: (link: Link) => settle(link), refuse: (error: unknown) => refuse(error) };
}

it.each(["opened to create", "Create link"])("shows and copies the address before the item is sent (%s)", async (how) => {
  const { actions, settle } = addressFirst();
  const made = vi.fn();
  const dialog = open(item, actions, how === "opened to create" ? { create: true, made } : {});
  if (how === "Create link") button(dialog, "Create link").click();
  const row = linkRow(dialog);
  await vi.waitFor(() => expect(row.address.value).toBe(url));
  expect(row.address.hidden).toBe(false);
  expect(actions.createLink, "the item goes behind it").toHaveBeenCalledExactlyOnceWith("members", true, expect.any(AbortSignal));
  if (how === "opened to create") expect(made).toHaveBeenCalledExactlyOnceWith(url);
  else await vi.waitFor(() => expect(button(dialog, "Copied")).toBeDefined());
  // Copying works meanwhile; who can open it doesn't change until the item is there.
  clipboard.mockClear();
  dialog.querySelector<HTMLButtonElement>(".link-action")!.click();
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(url);
  expect(visibility(dialog).disabled).toBe(true);
  settle({ url, visibility: "members", hide: true });
  await vi.waitFor(() => expect(visibility(dialog).disabled).toBe(false));
  expect(dialog.querySelector('[role="status"]')!.textContent).toBe("");
  if (how === "opened to create") expect(made).toHaveBeenCalledOnce();
});

it("says a link given out doesn't open yet when its item couldn't be sent, and sends it when opened again", async () => {
  const { actions, refuse } = addressFirst();
  const dialog = open(item, actions, { create: true });
  await vi.waitFor(() => expect(actions.createLink).toHaveBeenCalledOnce());
  refuse({ kind: "failed", message: "Yoke can't reach the sharing service." });
  await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')!.textContent)
    .toBe("This link doesn't open yet. Yoke keeps trying. Yoke can't reach the sharing service."));
  expect(linkRow(dialog).address.value).toBe(url);
  expect(visibility(dialog).disabled).toBe(true);
  expect(button(dialog, "Revoke link").disabled).toBe(false);
  button(dialog, "Close").click();

  const again = addressFirst();
  const reopened = open({ ...item, link: { url, visibility: "members", hide: true, sending: true } }, again.actions, { create: true });
  await vi.waitFor(() => expect(again.actions.createLink).toHaveBeenCalledOnce());
  again.settle({ url, visibility: "members", hide: true });
  await vi.waitFor(() => expect(visibility(reopened).disabled).toBe(false));
});

it("says of a thread's link whether later messages are added, and why not", () => {
  const says = (link: Partial<Link> | null, stopped?: "private" | "too_large") =>
    open({ ...item, thread: true, stopped: { now: () => stopped, watch: () => () => {} }, link: link ? { url, visibility: "members", ...link } : undefined }, service()).textContent;
  expect(says(null)).toContain("later messages are added");
  expect(says({ follows: true })).toContain("later messages are added");
  expect(says({})).toContain("when the link was made");
  expect(says({ follows: true }, "private")).toMatch(/No longer takes in later messages.*private/);
  expect(says({ follows: true }, "too_large")).toMatch(/No longer takes in later messages.*too long/);
});

it("says so while open once a thread's link takes in nothing more, and stops listening when closed", async () => {
  const { setStopped, threadLinkStopped } = await import("../threadLinkState");
  const stopped = threadLinkStopped("p", "thread-a");
  const now = vi.fn(stopped.now);
  const dialog = open({ ...item, thread: true, stopped: { ...stopped, now }, link: { url, visibility: "members", follows: true } }, service());
  expect(dialog.textContent).toContain("later messages are added");
  setStopped("p|thread-a", "private");
  expect(dialog.textContent).toMatch(/No longer takes in later messages.*private/);
  setStopped("p|thread-a", "current");
  expect(dialog.textContent).toContain("later messages are added");
  button(dialog, "Close").click();
  now.mockClear();
  setStopped("p|thread-a", "private");
  expect(now).not.toHaveBeenCalled();
});
