// @vitest-environment happy-dom
// What the Audit log's links send the Mac, from a press on the dialog to the command. The Rust test
// `an_audit_link_seals_what_the_window_sends_with_its_secrets_hidden` seals the same file's words.
import { beforeEach, expect, it, vi } from "vitest";
import fixture from "../../test-fixtures/audit-share.json";
import type { Project } from "../logic";
import type { SecretShareActions, SecretShareItem } from "./secretShare";
import { itemSharePublisher } from "../itemSharePublisher";
import { auditForm } from "./auditDialog";
import { registerSecretItemPublisher } from "./secretLinkButton";

const { call, state, dialog } = vi.hoisted(() => ({
  call: vi.fn(),
  dialog: vi.fn<(_item: SecretShareItem, _actions: SecretShareActions) => void>(),
  state: { role: "host", joined: null, mode: { kind: "view" }, selected: "p", projects: [] as unknown[], status: new Map<string, unknown>() },
}));
vi.mock("../app", async (actual) => ({ ...(await actual<object>()), call, state, render: vi.fn(), showNotice: vi.fn() }));
// The real app, loaded for the mock above, gives this module its own state.
vi.mock("../role", async (actual) => ({ ...(await actual<object>()), roleIn: () => state.role }));
vi.mock("./agentPanel", () => ({ openAgentPanel: vi.fn(), agentPanelFor: vi.fn() }));
vi.mock("./chatView", () => ({ showInChat: vi.fn() }));
vi.mock("./secretShare", () => ({ openSecretShare: dialog }));
vi.mock("./madeBeforeHide", () => ({ rereadMadeBefore: vi.fn(async () => {}) }));
vi.mock("../signin", () => ({ signedIn: (_t: string, then: () => void) => then(), signedInPerson: () => ({ user_id: "u" }), signInAgain: () => false }));
vi.mock("../people", () => ({ peopleMentions: () => [] }));

const project = { id: "p", name: "Yoke", folder: "/work", kitchen: { host: "local", name: "yoke" } } as Project;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.spyOn(Date.prototype, "toLocaleString").mockReturnValue("12/22/2026, 2:05:01 PM");
  vi.spyOn(Intl, "DateTimeFormat").mockReturnValue({ resolvedOptions: () => ({ timeZone: "UTC" }) } as Intl.DateTimeFormat);
  state.projects = [project, { ...project, id: "01M9HVYV5NYG2WAZ2W2D2HCSFW", name: "Acme takeover" }];
  state.status = new Map([["p", { agents: [{ name: "otter", role: "eng", state: "idle", backend: "claude", queue: 0 }] }]]);
  call.mockImplementation(async (cmd: string) => cmd === "audit_log" ? fixture.log : cmd === "channels_list" ? fixture.channels : cmd === "item_share_members_apart" ? false : null);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  registerSecretItemPublisher(itemSharePublisher);
});

async function sent(press: (el: HTMLElement) => HTMLElement) {
  const el = auditForm(project, vi.fn());
  document.body.replaceChildren(el);
  await vi.waitFor(() => expect(el.querySelectorAll(".audit-row")).toHaveLength(5));
  press(el).click();
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
  const [[item, actions]] = dialog.mock.calls;
  await actions.createLink("anyone", true, new AbortController().signal);
  const { visibility, hide, ...args } = call.mock.calls.find(([cmd]) => cmd === "item_share_create")![1];
  expect([visibility, hide]).toEqual(["anyone", true]);
  return { item, args };
}

it("sends one entry as the log records it, with the people it names", async () => {
  const { item, args } = await sent((el) => el.querySelectorAll<HTMLElement>(".audit-row .audit-link")[1]);
  expect(args).toEqual(fixture.sent.entry);
  expect(item).toEqual({ title: fixture.sent.entry.title, audit: "entry", link: undefined, membersApart: false });
});

it("sends the log without the name of a private channel or another project", async () => {
  const { item, args } = await sent((el) => el.querySelector<HTMLElement>(".audit-share")!);
  expect(args).toEqual(fixture.sent.log);
  expect(args.text).not.toMatch(/Board|Acme/);
  expect(item).toEqual({ title: "Audit log for Yoke", audit: "log", link: undefined, membersApart: false });
});

it("offers no link to anyone but the host", async () => {
  state.role = "guest";
  const el = auditForm(project, vi.fn());
  await vi.waitFor(() => expect(el.querySelectorAll(".audit-row")).toHaveLength(5));
  expect(el.querySelectorAll(".audit-share, .audit-link")).toHaveLength(0);
  state.role = "host";
});

it("keeps every entry about a message only the host sees out of a link", async () => {
  const { args } = await sent((el) => {
    // The two newest are about one: the host sees them here, with no link to make.
    expect([...el.querySelectorAll(".audit-row")].map((r) => r.querySelectorAll(".audit-link").length)).toEqual([0, 0, 1, 1, 1]);
    return el.querySelector<HTMLElement>(".audit-share")!;
  });
  expect(args.text).toContain("3 entries, newest first.");
  expect(args.text).not.toMatch(/lark|BBBB4/);
});

it("offers no link when it can't tell which entries only the host sees", async () => {
  call.mockImplementation(async (cmd: string) => cmd === "audit_log" ? { ...fixture.log, host_only: null } : null);
  const el = auditForm(project, vi.fn());
  await vi.waitFor(() => expect(el.querySelectorAll(".audit-row")).toHaveLength(5));
  expect(el.textContent).toContain("Yoke couldn't read this chat, so it can't make secret links to the log.");
  expect(el.querySelectorAll(".audit-share, .audit-link")).toHaveLength(0);
});
