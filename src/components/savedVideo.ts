// A finished recording stays on this Mac until the person chooses how to share it.
import { convertFileSrc } from "@tauri-apps/api/core";
import { button, h } from "../dom";
import { onStop } from "../stopSignal";
import { UPLOAD_PAGES } from "../shortClipLogic";
import "./savedVideo.css";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export const CAPTION_MAX = 2000;
const destinations = [
  { site: "X", url: "https://x.com/intent/tweet", text: true },
  { site: "LinkedIn", url: "https://www.linkedin.com/feed/?shareActive=true", text: true },
  ...(import.meta.env.YOKE_BROWSER ? [] : UPLOAD_PAGES.map(({ site, url }) => ({ site, url, text: false }))),
];

/** Show the saved file, with playback and actions that never publish without another choice. */
export function openSavedVideo(call: Call, saved: { path: string; early: boolean }, share?: (path: string) => void | Promise<void>, dismissed = () => {}) {
  const { path } = saved;
  const name = path.split("/").pop() ?? "Screen video";
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const video = h("video", { controls: "", preload: "metadata", "aria-label": "Saved screen video" });
  const caption = h("textarea", { rows: "3", maxlength: String(CAPTION_MAX), placeholder: "Add a caption…" });
  const previewNote = h("p", { class: "saved-video-preview-note muted", role: "status" }, "Loading the video…");
  const note = h("p", { class: "saved-video-note", role: "status", "aria-live": "polite" });
  const targets = h("div", { class: "saved-video-targets", role: "group", "aria-label": "Share video to", hidden: "" });
  let closed = false;
  let busy = false;
  let handingOff = false;
  const controls: (HTMLButtonElement | HTMLTextAreaElement)[] = [caption];
  const dialog = h("dialog", { class: "saved-video-dialog", "aria-label": "Saved video" });
  const run = async (work: () => Promise<void>, success: string, failure: string) => {
    if (closed || busy) return;
    busy = true;
    for (const c of controls) c.disabled = true;
    note.textContent = "";
    try {
      await work();
      if (!closed) note.textContent = success;
    } catch {
      if (!closed) note.textContent = failure;
    } finally {
      if (!closed) {
        busy = false;
        for (const c of controls) c.disabled = false;
      }
    }
  };
  const copy = button("Copy", () => void run(async () => {
    await call("screen_video_copy", { path, caption: caption.value });
  }, "Video and caption copied.", "Couldn't copy the video. Try again."), "btn screen-video-copy");
  copy.title = "Copy video and caption";
  const show = button("Show in Finder", () => void run(async () => {
    await call("screen_video_reveal", { path });
  }, "", "Couldn't show the video in Finder. Try again."), "btn screen-video-show");
  const toggle = button("Share", () => {
    if (busy) return;
    targets.hidden = !targets.hidden;
    toggle.setAttribute("aria-expanded", String(!targets.hidden));
    if (!targets.hidden) targets.querySelector<HTMLButtonElement>("button")?.focus();
  }, "btn primary screen-video-share");
  toggle.setAttribute("aria-expanded", "false");
  const native = button("Share via macOS", () => void run(async () => {
    const { left, top, right, bottom } = native.getBoundingClientRect();
    await call("screen_video_share", { path, caption: caption.value, rect: { left, top, right, bottom } });
  }, "Choose an app in the macOS share sheet.", "Couldn't open the macOS share sheet. Try again."), "btn");
  const links = destinations.map(({ site, url, text }) => button(`Open ${site}`, () => void run(async () => {
    const words = caption.value;
    const link = new URL(url);
    if (text && words.trim()) link.searchParams.set("text", words);
    await call("screen_video_copy", { path, caption: words });
    // Closing while the clipboard is being written cancels the browser handoff.
    if (closed) return;
    await call("open_url", { url: link.href.length <= 4096 ? link.href : url });
  }, `Video and caption copied. Add the video and finish your post in ${site}.`, `Couldn't open ${site}. Try again.`), "btn"));
  const project = share ? button("Create a project link", () => void run(async () => {
    video.pause();
    targets.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    // Sign-in and notices are ordinary page overlays. Keep the draft beneath them,
    // outside the modal top layer, while the project-link flow takes over.
    handingOff = true;
    dialog.close();
    dialog.show();
    handingOff = false;
    await share(path);
  }, "", "Couldn't open sharing. Try again."), "btn") : null;
  controls.push(copy, show, toggle, native, ...links, ...(project ? [project] : []));
  targets.append(native, ...links, ...(project ? [project] : []), h("p", { class: "muted" }, "Add the video on the site and post there, signed in as yourself. Copy includes your caption."));
  function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
    dismissed();
  }
  const unsubscribe = onStop(close);
  const closeButton = button("Close", close, "btn screen-video-close");
  dialog.append(
    h("h2", {}, "Your video"),
    h("p", { class: "saved-video-filename" }, saved.early ? `macOS stopped the recording early. Video saved: ${name}` : `Video saved: ${name}`),
    video, previewNote,
    h("p", { class: "saved-video-warning muted" }, "The video includes what was on screen and its sound. Nothing is hidden or blurred. Watch it before sharing."),
    h("label", { class: "saved-video-caption" }, "Caption", caption),
    h("div", { class: "saved-video-actions" }, toggle, show, copy, closeButton), targets, note,
  );
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!targets.hidden) {
      targets.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      toggle.focus();
    } else close();
  });
  dialog.addEventListener("close", () => { if (!handingOff && !dialog.open) close(); });
  video.addEventListener("loadedmetadata", () => { if (!closed) previewNote.textContent = ""; });
  video.addEventListener("error", () => { if (!closed) previewNote.textContent = "Couldn't play this video here. You can still show it in Finder or share it."; });
  document.body.append(dialog);
  dialog.showModal();
  void call<string>("screen_video_preview", { path }).then((approved) => {
    if (closed) return;
    if (typeof approved !== "string" || !approved) throw Error("No saved video");
    video.src = convertFileSrc(approved);
  }).catch(() => { if (!closed) previewNote.textContent = "Couldn't load the preview. You can still show the video in Finder or share it."; });
  return { el: dialog, close };
}
