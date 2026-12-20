// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { setReplyAudioNotice } from "../speech/playback";
import { replyAudioNotice } from "./replyAudioNotice";

const mounted: { destroy(): void }[] = [];
function mount() {
  const notice = replyAudioNotice();
  mounted.push(notice);
  document.body.append(notice.el);
  return notice;
}
const dismiss = () => setReplyAudioNotice(null);

afterEach(() => {
  for (const notice of mounted.splice(0)) notice.destroy();
  setReplyAudioNotice(null);
  document.body.replaceChildren();
});

it("shows a notice already pending when it mounts, and hides it when cleared", () => {
  setReplyAudioNotice({ text: "Speak has no credits left.", dismiss });
  const { el } = mount();
  expect(el.hidden).toBe(false);
  expect(el.textContent).toContain("Speak has no credits left.");
  setReplyAudioNotice(null);
  expect(el.hidden).toBe(true);
  expect(el.children).toHaveLength(0);
});

it("stops following notices and leaves the page once destroyed", () => {
  const notice = mount();
  setReplyAudioNotice({ text: "First notice", dismiss });
  notice.destroy();
  expect(document.querySelector(".vc-reply-notice")).toBeNull();
  setReplyAudioNotice({ text: "Later notice", dismiss });
  expect(notice.el.textContent).toContain("First notice");
  expect(notice.el.textContent).not.toContain("Later notice");
  setReplyAudioNotice(null);
  expect(notice.el.hidden).toBe(false);
});
