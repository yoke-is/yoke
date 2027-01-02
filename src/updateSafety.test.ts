// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST, type ChatEvent } from "./thread";
const state = { loaded: true, setup: false, role: "host", mode: { kind: "view" }, projects: [{ id: "p" }, { id: "q" }] };
const chat = { threads: new Map<string, ChatEvent[]>(), live: new Set<string>(), pollError: new Map() };
let parked = false, memory = false, voice = false, library = false, attachment = false;
vi.mock("./app", () => ({ state }));
vi.mock("./chat", () => ({ chat }));
vi.mock("./components/composer", () => ({ hasComposerDrafts: () => parked }));
vi.mock("./components/memoryView", () => ({ memoryBlocksRestart: () => memory }));
vi.mock("./components/libraryView", () => ({ libraryBlocksRestart: () => library }));
vi.mock("./voice/composer", () => ({ voiceBlocksRestart: () => voice }));
vi.mock("./components/attachments", () => ({ messageFor: () => ({ sent: attachment ? ["image"] : [] }) }));
let updateSafety: typeof import("./updateSafety").updateSafety;
beforeEach(async () => {
  updateSafety = (await import("./updateSafety")).updateSafety;
  parked = memory = voice = library = attachment = false;
  state.loaded = true; state.mode.kind = "view";
  chat.threads.clear(); chat.threads.set("p", []); chat.threads.set("q", []); chat.live.clear(); chat.pollError.clear();
  document.body.replaceChildren();
});
afterEach(() => document.body.replaceChildren());
describe("window update safety", () => {
  it("sees a reply in a different project's conversation until it finishes or is cancelled", () => {
    const sent: ChatEvent = { type: "sent", id: "m", at: 1, text: "work", to: "q", label: "AD", author: HOST };
    chat.threads.set("q", [sent]); expect(updateSafety().replying).toBe(true);
    chat.threads.set("q", [sent, { type: "reply", id: "m", at: 2, text: "working", file: "r", seq: 1, is_final: false }]);
    expect(updateSafety().replying).toBe(true);
    chat.threads.get("q")!.push({ type: "reply", id: "m", at: 3, text: "done", file: "r-final", seq: 2, is_final: true });
    expect(updateSafety().replying).toBe(false);
    chat.threads.set("q", [sent, { type: "cancelled", id: "m", at: 4 }]); expect(updateSafety().replying).toBe(false);
  });
  it("doesn't wait for an answer to a thumbs up on an image, which may never come", async () => {
    const { encodeReply } = await import("./replyLogic");
    const context = encodeReply({ id: "m", source: "reply|m|r", from: "AD", text: "[Image 1: A]", image: 1 });
    chat.threads.set("q", [{ type: "sent", id: "r", at: 1, text: "👍", to: "q", label: "AD", context, author: HOST }]);
    expect(updateSafety().replying).toBe(false);
    chat.pollError.set("r", "offline"); expect(updateSafety().replying).toBe(false);
    chat.threads.set("p", [{ type: "sent", id: "w", at: 1, text: "work", to: "p", label: "AD", author: HOST }, { type: "reply", id: "w", at: 2, text: "done", file: "f", seq: null, is_final: true }]);
    chat.pollError.set("w", "offline"); expect(updateSafety().replying).toBe(true);
    chat.pollError.clear();
  });
  it("doesn't wait for an agent's answer to a message to people", () => {
    chat.threads.set("q", [{ type: "sent", id: "d", at: 1, text: "@Dana look at this", to: "q", label: "AD", unwatched: true, author: HOST }]);
    expect(updateSafety().replying).toBe(false);
    chat.pollError.set("d", "offline"); expect(updateSafety().replying).toBe(false);
  });
  it("does not mistake an unread conversation or failed poll for a safe moment", () => {
    chat.threads.delete("q"); expect(updateSafety().replying).toBe(true);
    chat.threads.set("q", []); chat.pollError.set("m", "offline"); expect(updateSafety().replying).toBe(true);
  });
  it("checks parked drafts, memory edits, attachments and voice state", () => {
    parked = true; expect(updateSafety().draft).toBe(true); parked = false;
    memory = true; expect(updateSafety().draft).toBe(true); memory = false;
    attachment = true; expect(updateSafety().draft).toBe(true); attachment = false;
    voice = true; expect(updateSafety().recording).toBe(true); voice = false;
    library = true; expect(updateSafety().recording).toBe(true);
  });
  it("excludes the update popup itself but waits for another dialog or a canvas", () => {
    const popup = document.createElement("div"); popup.className = "update-prompt"; popup.setAttribute("role", "dialog"); document.body.append(popup);
    expect(updateSafety().dialog).toBe(false);
    const other = popup.cloneNode() as HTMLElement; other.className = "other"; document.body.append(other);
    expect(updateSafety().dialog).toBe(true); other.remove();
    const canvas = document.createElement("div"); canvas.className = "canvas-host"; document.body.append(canvas);
    expect(updateSafety().editing).toBe(true);
  });
  it("protects a task's unsent discussion message and live-terminal input even when they are not focused", () => {
    const input = document.createElement("textarea"); input.dataset.updateDraft = ""; input.value = "not sent"; document.body.append(input);
    expect(updateSafety().draft).toBe(true); input.value = ""; expect(updateSafety().draft).toBe(false);
  });
});
