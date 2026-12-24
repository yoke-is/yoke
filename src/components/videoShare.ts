// Share for a saved screen video: who may open its secret link, the upload's progress, and the link
// once the whole video is up. The Mac seals and uploads it (video_links.rs), and goes on when this
// dialog closes, Yoke quits or the connection drops; Share this Project lists each one.
import { Link, Shield } from "lucide";
import { call, showNotice } from "../app";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { signedIn } from "../signin";
import { onStop } from "../stopSignal";
import { LINK_COPIED_MS, writeClipboard } from "./copyButton";
import { icon } from "./icons";
import type { SecretLinkVisibility } from "./secretShare";
import "./secretShare.css";
import "./videoShare.css";

/** One video shared from a project, as the Mac has it (`VideoLink` in video_links.rs). */
export interface VideoLink {
  path: string;
  title: string;
  status: "uploading" | "live" | "revoking" | "failed";
  /** Only once the link opens. */
  url: string | null;
  visibility: SecretLinkVisibility;
  /** A change of who can open it that the server hasn't confirmed. */
  unconfirmed: boolean;
  sent: number;
  total: number;
  problem: string | null;
}

/** Told whenever this window changes a project's shared videos. */
export const VIDEO_LINKS_CHANGED = "yoke:video-links";
export const VIDEO_POLL_MS = 1000;
export const NOT_REDACTED = "The video shows whatever was on screen while it recorded, and plays its sound. Nothing in it is hidden or blurred, for members or anyone else. Watch it before you share it.";

const said = (e: unknown, otherwise: string) => {
  const { kind, message } = (e ?? {}) as Partial<UiError>;
  return kind && message && message.length <= 300 ? message : otherwise;
};

/** How far an upload is, in words. */
export function uploadText(link: Pick<VideoLink, "sent" | "total">): string {
  const percent = link.total ? Math.floor((link.sent / link.total) * 100) : 0;
  return `Uploading: ${percent}%`;
}

/** Opens Share for the saved video at `path`, to share from project `id`. */
export function openVideoShare(id: string, path: string, finished?: (error?: unknown) => void): void {
  signedIn("share this video", () => void open(id, path, finished), () => finished?.());
}

/** One dialog at a time: a second press while the first is read opens nothing. */
let opening = false;

async function open(id: string, path: string, finished?: (error?: unknown) => void) {
  if (opening || document.querySelector(".video-share")) {
    finished?.(Error("Sharing is already open"));
    return;
  }
  opening = true;
  await show(id, path, finished).finally(() => { opening = false; });
}

async function show(id: string, path: string, finished?: (error?: unknown) => void) {
  const read = async (check = false) => (await call<VideoLink[]>("video_links", { id, ...(check ? { check, path } : {}) })).find((l) => l.path === path);
  let link: VideoLink | undefined;
  let membersApart = false;
  try {
    [link, membersApart] = await Promise.all([
      read(),
      // Only the wording depends on it.
      call<boolean>("item_share_members_apart", { id }).catch(() => false),
    ]);
  } catch (e) {
    showNotice(said(e, "Couldn't read this video's link. Try again."));
    finished?.(e);
    return;
  }
  /** What the person asked for is under way: no other action starts, and no poll is drawn. */
  let busy = false;
  let closed = false;
  /** Counts actions, so a poll sent before one is dropped when it answers after. */
  let actions = 0;
  let asking = false;
  let copied: ReturnType<typeof setTimeout> | undefined;
  let polling: ReturnType<typeof setTimeout> | undefined;

  const frame = h("img", { class: "video-share-frame", alt: "First frame of the video", hidden: "" });
  const title = h("input", { type: "text", "aria-label": "Title", placeholder: "Screen video", maxlength: "200" });
  const select = h("select", { "aria-label": "Visibility" },
    h("option", { value: "members" }, membersApart ? "Only you" : "Project members only"),
    h("option", { value: "anyone" }, "Anyone with the link"));
  const unsure = h("option", { value: "", disabled: "", hidden: "" }, "Choose who can open it");
  const who = h("p", { class: "secret-share-muted" });
  const warning = h("p", { class: "video-share-warning" }, NOT_REDACTED);
  const progress = h("progress", { "aria-label": "Upload" });
  const address = h("input", { "aria-label": "Secret link", readonly: "", type: "url" });
  const copy = button("Copy link", () => {
    if (!link?.url) return;
    void writeClipboard(link.url).then(() => {
      if (closed) return;
      copy.textContent = "Copied";
      clearTimeout(copied);
      copied = setTimeout(() => { copy.textContent = "Copy link"; }, LINK_COPIED_MS);
    }, () => { status.textContent = "Couldn't copy the link."; });
  }, "btn primary");
  const status = h("p", { role: "status", "aria-atomic": "true", class: "secret-share-status" });
  const share = button("Share video", () => void run("Couldn't share the video. Try again.", () =>
    call("video_link_share", { id, path, title: title.value, visibility: select.value })), "btn primary");
  const revoke = button("", () => {
    // Nobody has the link of a video still on its way, so ending that asks nothing.
    if (link?.status === "live" && !asking) {
      asking = true;
      draw();
      keep.focus();
      return;
    }
    asking = false;
    void run("Couldn't revoke the link. Try again.", () => call("video_link_revoke", { id, path }));
  }, "btn danger");
  const keep = button("Keep link", () => { asking = false; draw(); revoke.focus(); }, "btn");
  const dismiss = button("Dismiss", () => void run("Couldn't dismiss it. Try again.", () => call("video_link_revoke", { id, path })), "btn");
  const close = button("Close", finish, "btn");
  const uploading = h("section", { class: "secret-share-section" }, progress,
    h("p", { class: "secret-share-muted" }, "You can close this: the upload goes on, and Share this Project shows the link when it's ready."));
  const ready = h("section", { class: "secret-share-section" },
    h("h3", { class: "secret-share-label" }, icon(Link), "Share secret link"),
    h("div", { class: "secret-share-field-row" }, address, copy),
    h("p", { class: "secret-share-muted" }, "It stops working 90 days after someone last opened it."));
  const dialog = h("dialog", { class: "secret-share-dialog video-share", "aria-label": "Share this video" },
    h("header", {}, h("h2", {}, "Share this video")),
    h("div", { class: "secret-share-body" },
      frame,
      h("label", { class: "video-share-title" }, h("span", { class: "secret-share-label" }, "Title"), title),
      h("section", { class: "secret-share-access" },
        h("div", { class: "secret-share-access-row" },
          h("span", { class: "secret-share-label" }, icon(Shield), "Who can open it"), select), who),
      warning, uploading, ready),
    h("footer", {}, status, h("div", {}, revoke, keep, dismiss, share, close)));

  function draw() {
    const now = link?.status;
    const none = !now || now === "failed";
    title.disabled = busy || !none;
    if (!none) title.value = link!.title;
    // Changed only before the upload starts or once the link opens.
    select.disabled = busy || now === "uploading" || now === "revoking";
    // Either may be in force, so neither shows as chosen, and either can be chosen.
    if (link?.unconfirmed) select.prepend(unsure);
    else unsure.remove();
    if (!none) select.value = link!.unconfirmed ? "" : link!.visibility;
    who.textContent = !select.value
      ? "Until it's confirmed, treat it as open to anyone with the link."
      : select.value === "anyone"
        ? "Anyone who gets the link can watch it, without signing in."
        : membersApart
          ? "Only you can open it. This project's members joined it on another server, so they can't sign in to its links."
          : "Only signed-in members of this project can open it.";
    uploading.hidden = now !== "uploading";
    if (now === "uploading") {
      progress.max = link!.total;
      progress.value = link!.sent;
    }
    ready.hidden = !link?.url;
    address.value = link?.url ?? "";
    share.hidden = !none;
    share.disabled = busy;
    dismiss.hidden = now !== "failed";
    dismiss.disabled = busy;
    if (now !== "live") asking = false;
    revoke.hidden = none;
    revoke.disabled = busy;
    revoke.textContent = now === "uploading" ? "Cancel upload" : asking ? "Revoke: it stops opening for everyone" : "Revoke link";
    keep.hidden = !asking;
    keep.disabled = busy;
    if (busy) return;
    status.textContent = now === "revoking"
      ? "Revoking is unconfirmed. Press Revoke link to try again."
      : link?.unconfirmed
        ? "Who can open it is unconfirmed. Choose it again or revoke the link."
        : now === "uploading"
          ? link!.problem ?? uploadText(link!)
          : now === "failed" ? link!.problem ?? "" : "";
  }

  /** Do one thing the person asked for, then show what the Mac has after it. */
  async function run(failure: string, action: () => Promise<unknown>) {
    if (busy || closed) return;
    busy = true;
    actions++;
    const focused = document.activeElement;
    status.textContent = "";
    draw();
    let problem = "";
    try {
      await action();
    } catch (e) {
      problem = said(e, failure);
    }
    try {
      link = await read();
    } catch {
      problem ||= "Couldn't read this video's link. Try again.";
    }
    busy = false;
    window.dispatchEvent(new CustomEvent(VIDEO_LINKS_CHANGED, { detail: id }));
    if (closed) return;
    draw();
    if (problem) status.textContent = problem;
    if (document.activeElement === document.body && focused instanceof HTMLElement) {
      const next = [focused, ready.hidden ? revoke : copy, share, close].find((el) => el.isConnected && !el.hidden && !el.matches(":disabled"));
      next?.focus({ preventScroll: true });
    }
    poll();
  }

  function poll() {
    clearTimeout(polling);
    if (closed || link?.status !== "uploading") return;
    polling = setTimeout(() => {
      const before = actions;
      void read().then((now) => {
        if (closed || busy || before !== actions) return;
        const was = link?.status;
        link = now;
        draw();
        if (was !== link?.status) window.dispatchEvent(new CustomEvent(VIDEO_LINKS_CHANGED, { detail: id }));
        // One failed read is tried again with the next.
      }, () => {}).finally(() => { if (before === actions) poll(); });
    }, VIDEO_POLL_MS);
  }

  function finish() {
    if (dialog.open) dialog.close();
    if (closed) return;
    closed = true;
    clearTimeout(polling);
    clearTimeout(copied);
    unsubscribe();
    dialog.remove();
    finished?.();
  }
  const unsubscribe = onStop(finish);

  select.addEventListener("change", () => {
    if (link?.status !== "live") return draw();
    const visibility = select.value;
    void run("Couldn't change who can open the link. Try again.", () => call("video_link_visibility", { id, path, visibility }));
  });
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); finish(); });
  dialog.addEventListener("close", finish, { once: true });
  // Shared before, the title and choice are the ones it was made with, to try again from.
  if (link?.status === "failed") {
    title.value = link.title;
    select.value = link.visibility;
  }
  draw();
  document.body.append(dialog);
  dialog.showModal();
  poll();
  if (link?.status === "live") {
    const before = actions;
    read(true).then((now) => {
      if (closed || busy || before !== actions) return;
      link = now;
      draw();
      if (now) return;
      status.textContent = "This video's link has ended. Share it again for a new one.";
      window.dispatchEvent(new CustomEvent(VIDEO_LINKS_CHANGED, { detail: id }));
      // Without an answer it stays as this Mac knows it.
    }, () => {});
  }
  // Only a picture: without it, the dialog works the same.
  call<string>("screen_video_frame", { path }).then((src) => {
    frame.src = src;
    frame.hidden = false;
  }, () => {});
}
