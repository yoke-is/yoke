import { beforeEach, describe, expect, it, vi } from "vitest";

const state = { role: "host", setup: false, projects: [{ id: "01M9HVYV5NYG2WAZ2W2D2HCSFV" }], joined: [] as unknown[] };
const select = vi.fn();
const showInChat = vi.fn();
const openSharedBead = vi.fn();
const forgetLeftCard = vi.fn();
vi.mock("./app", () => ({ call: vi.fn(), select, setView: vi.fn(), state }));
vi.mock("./board", () => ({ openSharedBead, forgetLeftCard }));
vi.mock("./role", () => ({ isGuestIn: () => false, joinedIn: () => undefined }));
vi.mock("./components/chatView", () => ({ showInChat }));
vi.mock("./components/toast", () => ({ toast: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const { openSharedItem, notHere } = await import("./sharedItemNavigation");
const message = { project: "01M9HVYV5NYG2WAZ2W2D2HCSFV", kind: "message" as const, id: "01MAB89KXCXZPW1PS1HE3E6YJK" };

describe("a message link in the window", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens the message in its project when this Mac has it", () => {
    expect(openSharedItem(message)).toBe(true);
    expect(select).toHaveBeenCalledWith("01M9HVYV5NYG2WAZ2W2D2HCSFV");
    expect(showInChat).toHaveBeenCalledWith("01M9HVYV5NYG2WAZ2W2D2HCSFV", "01MAB89KXCXZPW1PS1HE3E6YJK", expect.any(Function), false);
    expect(forgetLeftCard).not.toHaveBeenCalled();
  });

  it("opens a task's link on the Board without the card that Board was left on", () => {
    expect(openSharedItem({ ...message, kind: "task", id: "yoke-1" })).toBe(true);
    expect(openSharedBead).toHaveBeenCalledWith(message.project, "yoke-1", "task", expect.any(Function));
    expect(forgetLeftCard).toHaveBeenCalledWith(message.project);
    expect(forgetLeftCard.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]);
  });

  it("opens a thread's link at its first message, with the thread open", () => {
    expect(openSharedItem({ ...message, id: `thread-${message.id}` })).toBe(true);
    expect(showInChat).toHaveBeenCalledWith(message.project, message.id, expect.any(Function), true);
  });

  it("opens nothing for a project this Mac doesn't have, and says so", () => {
    expect(openSharedItem({ ...message, project: "01MZZZZZZZZZZZZZZZZZZZZZZZ" })).toBe(false);
    expect(select).not.toHaveBeenCalled();
    expect(showInChat).not.toHaveBeenCalled();
    expect(notHere(message)).toBe("That message is in a project that isn't in Yoke on this Mac.");
    expect(notHere({ ...message, kind: "task" })).toBe("Open this project before opening the shared item.");
  });
});
