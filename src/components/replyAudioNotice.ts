import { button, h } from "../dom";
import { onReplyAudioNotice } from "../speech/playback";

/** A durable audio notice occupies composer space instead of covering its controls. */
export function replyAudioNotice(): { el: HTMLElement; destroy(): void } {
  const el = h("div", { class: "vc-reply-notice", hidden: "" });
  const unsubscribe = onReplyAudioNotice(notice => {
    el.hidden = !notice;
    el.replaceChildren(...(notice ? [h("div", { class: "speak-refusal", role: "region", "aria-label": "Reply audio notice" },
      h("span", {}, notice.text),
      notice.openSettings ? button("Open Settings", notice.openSettings) : null,
      button("Dismiss", notice.dismiss))] : []));
  });
  return { el, destroy() { unsubscribe(); el.remove(); } };
}
