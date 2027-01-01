// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { projects: [{ id: "p", name: "P" }], joined: [], mode: { kind: "view" }, selected: "p" } }));
vi.mock("../app", () => app);
vi.mock("../chat", () => ({ chat: { threads: new Map() } }));
vi.mock("../role", () => ({ isGuestIn: () => false, joinedIn: () => undefined }));
vi.mock("../room", () => ({ roomMembers: () => [{ id: "ann", name: "Ann Lee" }, { id: "bo", name: "Bo Diaz" }] }));
vi.mock("../settingsFront", () => ({ settingsInFront: () => false, hidePanels: () => {}, putSettingsBehind: () => {} }));
vi.mock("../supportDm", () => ({ closeSupport: () => {}, whenKnown: () => {} }));
vi.mock("../signin", () => ({ signedInPerson: () => ({ user_id: "me" }) }));
vi.mock("./toRow", () => ({ syncTo: () => {} }));
vi.mock("./attachmentViewer", () => ({ openViewer: () => {} }));

const said = (id: string, from: string, text: string, over = {}) => ({ id, from, to: "dmg-1", text, at: 1, delivered: true, when: 1, ...over });
let messages: unknown[] = [];

beforeEach(() => {
  messages = [];
  app.call.mockImplementation((cmd: string) => Promise.resolve(
    cmd === "dm_conversations" ? { me: "me", conversations: [{ with: "dmg-1", people: ["ann", "bo"], name: "Lunch", last: said("1", "ann", "hi"), unread: 0 }] }
    : cmd === "dm_conversation" ? { me: "me", messages } : null));
});

async function shown(): Promise<HTMLElement> {
  const dm = await import("../dm");
  const { dmPanel } = await import("./dmPanel");
  await dm.refreshDms();
  dm.openDm("p", "dmg-1");
  await dm.refreshDms();
  return dmPanel({ id: "p", name: "P" } as never)!;
}
const words = (el: Element | null) => el?.textContent;

it("names a conversation of several and its people, and who wrote each line", async () => {
  messages = [said("1", "ann", "Noon?"), said("2", "bo", "Yes"), said("3", "me", "Good", { delivered: false, waiting: ["bo"] })];
  const panel = await shown();
  expect(words(panel.querySelector("h3"))).toBe("Lunch");
  expect(words(panel.querySelector(".dm-people"))).toBe("You, Ann Lee and Bo Diaz");
  expect([...panel.querySelectorAll(".dm-who")].map((x) => words(x)?.split(",")[0])).toEqual(["Ann Lee", "Bo Diaz", "You"]);
  expect(words(panel.querySelector(".dm-status"))).toBe("Not delivered to Bo Diaz yet · Send again");
});

it("says before the first message who sees it, and that no agent does", async () => {
  const panel = await shown();
  const notice = panel.querySelector<HTMLElement>(".dm-notice")!;
  expect(notice.hidden).toBe(false);
  expect(words(notice)).toBe("Only the people in this conversation see it, and no agent does. A message you send can't be recalled.");
});
