// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { SecretShareActions, SecretShareItem, SecretShareLink, SecretShareOpening } from "./components/secretShare";
import { itemSharePublisher } from "./itemSharePublisher";

const { state, auth, call, apart, showDialog, clipboard, signInAgain, signedIn, reread } = vi.hoisted(() => ({
  signInAgain: vi.fn((_e: unknown, _what: string, _then: () => void) => false),
  signedIn: vi.fn((_title: string, then: () => void) => then()),
  state: {
    role: "host", joined: [] as { room: string }[],
    mode: { kind: "view" }, selected: "project", projects: [{ id: "project" }, { id: "other" }],
    status: new Map([["project", { agents: [{ name: "dragon-7", backend: "claude" }] }]]),
  },
  auth: { current: { user_id: "user_first" } as { user_id: string } | null },
  clipboard: vi.fn(async (_text: string) => {}),
  call: vi.fn(),
  apart: vi.fn(async (_args: { id: string }) => false),
  showDialog: vi.fn<(_item: SecretShareItem, _actions: SecretShareActions, _opening?: SecretShareOpening) => void>(),
  reread: vi.fn(async () => {}),
}));
// Whether the project's links are apart is asked beside every read; `call` sees only the link's own requests.
vi.mock("./app", () => ({
  state,
  call: (cmd: string, args: { id: string }) => cmd === "item_share_members_apart" ? apart(args) : call(cmd, args),
  showNotice: vi.fn(),
}));
vi.mock("./chat", () => ({ chat: {} }));
vi.mock("./agents", () => ({ agents: { aliases: { project: { "dragon-7": "Dragon" } } } }));
vi.mock("./people", () => ({
  peopleMentions: () => [
    { handle: "Mary", person: { name: "Mary Major", photo: "https://img.clerk.com/mary" } },
    { handle: "Dragon-Host", person: { name: "Dragon Host", self: true } },
  ],
}));
vi.mock("./components/secretShare", () => ({ openSecretShare: showDialog }));
vi.mock("./components/madeBeforeHide", () => ({ rereadMadeBefore: reread }));
vi.mock("./signin", () => ({
  signedIn,
  signedInPerson: () => auth.current,
  signInAgain,
}));

const selected = {
  project: "project", kind: "message", id: "message#0", title: "Chosen message",
  text: "# Heading\n\nOnly this item.\n\n```\n## Example\n```",
} as const;
const link: SecretShareLink = { url: "https://yoke.is/s/mock#k=mock", visibility: "members" };
const request = { id: "project", target: { kind: "message", id: "message#0" } };

function opener(): HTMLButtonElement {
  return document.body.appendChild(document.createElement("button"));
}

beforeEach(() => {
  vi.clearAllMocks();
  signInAgain.mockReset().mockReturnValue(false);
  signedIn.mockReset().mockImplementation((_title, then) => then());
  call.mockReset().mockResolvedValue(link);
  apart.mockReset().mockResolvedValue(false);
  auth.current = { user_id: "user_first" };
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
  state.role = "host";
  state.joined = [];
  state.selected = "project";
  document.body.replaceChildren();
});

const who = [
  { name: "dragon-7", agent: "claude" }, { name: "Dragon", agent: "claude" },
  { name: "Mary", photo: "https://img.clerk.com/mary" }, { name: "Dragon-Host" },
];

it("loads the selected item before opening and dispatches narrow native requests", async () => {
  itemSharePublisher.open(selected, opener());
  expect(call).toHaveBeenCalledExactlyOnceWith("item_share_get", request);
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  const [[item, actions]] = showDialog.mock.calls;
  expect(item).toEqual({
    title: selected.title, textBlock: selected.text, headers: "# Heading", link, membersApart: false,
  });
  expect(apart).toHaveBeenCalledExactlyOnceWith({ id: "project" });
  expect(actions.emailLink).toBeUndefined();

  const { signal } = new AbortController();
  await actions.createLink("members", false, signal);
  await actions.setVisibility(link, "anyone", true, signal);
  await actions.revokeLink(link, signal);
  expect(call.mock.calls.slice(1)).toEqual([
    // With who the project's names are, so the link's page draws its @-mentions as pills.
    ["item_share_create", {
      ...request, title: selected.title, text: selected.text, visibility: "members", hide: false, author: "",
      who,
      // People's full names, not only their handles, so the card and Hide sensitive data hide a
      // surname too; never the host's.
      people: ["Mary Major"],
    }],
    // With the message's words: its link may be made again, sealed for its new audience.
    ["item_share_visibility", {
      ...request, title: selected.title, text: selected.text, visibility: "anyone", hide: true, author: "", who, people: ["Mary Major"],
    }],
    ["item_share_revoke", request],
  ]);
  // The notice of links made before Hide sensitive data reads the Mac's list after each change.
  expect(reread).toHaveBeenCalledTimes(3);
});

it("makes a message's link with its sender, for the card the Mac builds, and says so", async () => {
  itemSharePublisher.open({ ...selected, author: "Dragon" }, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  const [[item, actions]] = showDialog.mock.calls;
  expect(item.textBlock).toBe(selected.text);
  await actions.addressLink!("anyone", true, new AbortController().signal);
  await actions.createLink("anyone", true, new AbortController().signal);
  expect(call.mock.calls[2]).toEqual(["item_share_create", expect.objectContaining({ author: "Dragon", text: selected.text })]);
  // The address comes first, for the same item, words and audience.
  expect(call.mock.calls[1]).toEqual(["item_share_create", { ...call.mock.calls[2][1], address: true }]);
  expect(call.mock.calls[2][1]).not.toHaveProperty("address");
});

it("tells the dialog when the project's links live in a room only its owner is in", async () => {
  apart.mockResolvedValue(true);
  itemSharePublisher.open(selected, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][0].membersApart).toBe(true);
});

it("opens with the usual words when the check of where links live fails", async () => {
  apart.mockRejectedValue(new Error("unreadable"));
  itemSharePublisher.open(selected, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][0]).toMatchObject({ link, membersApart: false });
});

it.each(["task", "epic"] as const)("offers the %s kind only its link, without text or header copies", async (kind) => {
  itemSharePublisher.open({ ...selected, kind, id: "yoke-1" }, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][0]).toEqual({ title: selected.title, link, membersApart: false });
  await showDialog.mock.calls[0][1].createLink("anyone", true, new AbortController().signal);
  expect(call.mock.calls[1][1], "only a message's link has a card preview").not.toHaveProperty("author");
  // Hide sensitive data tells the project's people from its host and agents by these.
  expect(call.mock.calls[1][1]).toMatchObject({ hide: true, people: ["Mary Major"] });
});

it.each(["project", "role", "joined room", "opener", "account"] as const)("discards an open when its %s changes before the load returns", async (changed) => {
  const control = opener();
  let didLoad!: (link: SecretShareLink) => void;
  call.mockReturnValue(new Promise(resolve => { didLoad = resolve; }));
  itemSharePublisher.open(selected, control);
  if (changed === "project") state.selected = "other";
  if (changed === "role") state.role = "guest";
  if (changed === "joined room") state.joined = [{ room: selected.project }];
  if (changed === "opener") control.remove();
  if (changed === "account") auth.current = { user_id: "user_second" };
  didLoad(link);
  await Promise.resolve();
  expect(showDialog).not.toHaveBeenCalled();
});

it.each([[false, { create: true }], [true, { again: true }]] as const)("opens when a redraw replaces its button during the read (made again: %s)", async (again, opening) => {
  const keyed = (key: string) => {
    const control = opener();
    control.dataset.focusKey = key;
    return control;
  };
  const control = keyed("message-secret-link:project:message#0");
  let didLoad!: (link: SecretShareLink) => void;
  call.mockReturnValue(new Promise(resolve => { didLoad = resolve; }));
  itemSharePublisher.open(selected, control, again);
  control.remove();
  keyed("message-secret-link:project:message#0");
  didLoad(link);
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][2]).toMatchObject({ ...opening, from: control });
});

it("discards an open when only another message's button is left after the read", async () => {
  const control = opener();
  control.dataset.focusKey = "message-secret-link:project:message#0";
  let didLoad!: (link: SecretShareLink) => void;
  call.mockReturnValue(new Promise(resolve => { didLoad = resolve; }));
  const copied = itemSharePublisher.open(selected, control);
  control.remove();
  opener().dataset.focusKey = "message-secret-link:project:message#1";
  didLoad(link);
  await expect(copied).resolves.toBe(false);
  expect(showDialog).not.toHaveBeenCalled();
});

it("does not publish from a joined room on a Mac that also hosts projects", () => {
  state.joined = [{ room: selected.project }];
  const control = opener();
  expect(itemSharePublisher.canShare(selected.project)).toBe(false);
  itemSharePublisher.open(selected, control);
  expect(call).not.toHaveBeenCalled();
});

it("refuses guest access and does not dispatch aborted actions", async () => {
  const control = opener();
  state.role = "guest";
  itemSharePublisher.open(selected, control);
  expect(call).not.toHaveBeenCalled();
  state.role = "host";
  itemSharePublisher.open(selected, control);
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  const [[, actions]] = showDialog.mock.calls;
  const cancelled = new AbortController();
  cancelled.abort();
  expect(() => actions.createLink("anyone", true, cancelled.signal)).toThrow();
  expect(call).toHaveBeenCalledExactlyOnceWith("item_share_get", request);
});

it("one click opens the dialog to make the link, and copies the address it hands back", async () => {
  call.mockResolvedValue(null);
  const copied = itemSharePublisher.open(selected, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  const [[item, , opening]] = showDialog.mock.calls;
  expect(item.link).toBeUndefined();
  expect(opening).toMatchObject({ create: true });
  expect(clipboard).not.toHaveBeenCalled();
  opening!.made!(link.url);
  await expect(copied).resolves.toBe(true);
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(link.url);
  await expect(opening!.copied).resolves.toBe(true);
});

it.each([
  [["r@1", "r"], null, { name: true, messages: 1 }, {}],
  [["r@2", "x@9"], null, { name: false, messages: 1 }, {}],
  [["r"], link, { name: true, messages: 0 }, { create: true }],
  [["x@9"], null, undefined, { create: true }],
  [null, null, "unread", {}],
] as const)("a thread holding private lines %j (link: %j) says %j, and makes no link until asked", async (lines, made, held, opening) => {
  call.mockImplementation(async (cmd) => cmd === "item_share_get" ? made : lines ?? Promise.reject(new Error("unread")));
  const copied = itemSharePublisher.open({ ...selected, id: "thread-r", lines: ["r@1", "r@2"], named: "r" }, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(call).toHaveBeenCalledWith("item_share_private", { id: "project", root: "r" });
  const [[item, , how]] = showDialog.mock.calls;
  expect(item.private).toEqual(held);
  if ("create" in opening) return expect(how).toMatchObject(opening);
  expect(how).toEqual({ from: expect.any(HTMLButtonElement) });
  await expect(copied).resolves.toBe(false);
});

it("copies nothing when no link comes of the click", async () => {
  const copied = itemSharePublisher.open(selected, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  showDialog.mock.calls[0][2]!.made!(null);
  await expect(copied).resolves.toBe(false);
  expect(clipboard).not.toHaveBeenCalled();
});

it("copies nothing when the read fails or the open is discarded", async () => {
  call.mockRejectedValueOnce(new Error("relay down"));
  await expect(itemSharePublisher.open(selected, opener())).resolves.toBe(false);
  const control = opener();
  let didLoad!: (link: SecretShareLink) => void;
  call.mockReturnValueOnce(new Promise(resolve => { didLoad = resolve; }));
  const copied = itemSharePublisher.open(selected, control);
  control.remove();
  didLoad(link);
  await expect(copied).resolves.toBe(false);
  expect(clipboard).not.toHaveBeenCalled();
  expect(showDialog).not.toHaveBeenCalled();
});

it("opens without copying or publishing when the click has to wait for a first sign-in", async () => {
  auth.current = null;
  let finishSignIn!: () => void;
  signedIn.mockImplementationOnce((_title, then) => { finishSignIn = then; });
  call.mockResolvedValue(null);
  const copied = itemSharePublisher.open(selected, opener());
  auth.current = { user_id: "user_first" };
  finishSignIn();
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][2]).toEqual({ from: expect.any(HTMLButtonElement) });
  await expect(copied).resolves.toBe(false);
  expect(clipboard).not.toHaveBeenCalled();
});

it("makes no link again when Make again has to wait for a first sign-in", async () => {
  auth.current = null;
  let finishSignIn!: () => void;
  signedIn.mockImplementationOnce((_title, then) => { finishSignIn = then; });
  const control = opener();
  control.dataset.focusKey = "message-secret-link:project:message#0";
  itemSharePublisher.open(selected, control, true);
  control.remove();
  opener().dataset.focusKey = "message-secret-link:project:message#0";
  auth.current = { user_id: "user_first" };
  finishSignIn();
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][2]).toEqual({ from: expect.any(HTMLButtonElement) });
});

it("makes no link again when Make again has to wait for a second sign-in", async () => {
  call.mockRejectedValueOnce({ kind: "auth" });
  signInAgain.mockImplementationOnce((_e, _what, then) => { then(); return true; });
  itemSharePublisher.open(selected, opener(), true);
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][2]).toEqual({ from: expect.any(HTMLButtonElement) });
});

it("opens a dialog after signing in again without the click's ended clipboard write", async () => {
  call.mockRejectedValueOnce({ kind: "auth" }).mockResolvedValue(null);
  signInAgain.mockImplementationOnce((_e, _what, then) => { then(); return true; });
  const copied = itemSharePublisher.open(selected, opener());
  await vi.waitFor(() => expect(showDialog).toHaveBeenCalledOnce());
  expect(showDialog.mock.calls[0][2]).toEqual({ from: expect.any(HTMLButtonElement) });
  await expect(copied).resolves.toBe(false);
  expect(clipboard).not.toHaveBeenCalled();
});
