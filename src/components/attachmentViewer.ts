// An attachment or a message's image, shown large over the window. A PDF opens on the picture
// of its first page and fills in the rest, a few pages at a time, as the person scrolls.
import { Copy, Download, LifeBuoy, MessageCircleQuestionMark, MessageSquare, NotebookPen, Share } from "lucide";
import { button, h } from "../dom";
import { browserGuest } from "../platform";
import { callOwner } from "../role";
import { NAMED } from "../web/pictureFiles";
import { cameraToggle } from "./cameraBubble";
import { confirmDialog } from "./confirmDialog";
import { writeClipboard } from "./copyButton";
import { dismissible, typedIn } from "./dismiss";
import { blogShare } from "./blogShare";
import { FacebookLogo, icon, iconButton, LinkedInLogo, ScreenRecordIcon, ShareBoxIcon, SketchPencilIcon, XLogo, type Icon } from "./icons";
import { topLayer, topModal } from "./modal";
import { asPngBase64, copyDisplayedImage, copyPicture, isShareableImage } from "./imageClipboard";
import { zoomable } from "./viewerZoom";
import { createViewerAnnotation } from "./viewerAnnotation";
import { asideLoses, cancelStep, endSteps, focusArrow, joinSteps, wanted, type Step } from "./viewerSteps";

export interface Viewed {
  name: string;
  /** The picture to show (a PDF's first page), as a data URL. */
  picture: string;
  /** Makes what shows under the picture's actions, if anything, given what closes the viewer.
   *  Its style hides it while the Share options are open, and Tab passes it by. */
  extra?: (close: () => void) => HTMLElement | null;
  /** A PDF, and where it is on this Mac when it is. */
  pdf?: { path?: string };
  /** The chat it is in, and the file on this Mac it was attached from: Download then saves the picture
   *  itself, as the button on it does, until it is sketched on. */
  from?: { project: string; msg?: string; path?: string };
  /** For a sketch: opens its drawing in the sketch editor, once the viewer has closed. */
  edit?: () => void;
}

export interface ViewerActions {
  /** Each action receives the image currently displayed in the viewer. */
  copy: (picture: string) => Promise<void>;
  /** True after saving the image, or words saying where; false when the person dismisses the picker. */
  download: (picture: string) => Promise<boolean | string>;
  /** Opens Chat after the image viewer closes. */
  chat?: (picture: string) => void;
  /** Asks Help about the image, and files a support ticket about it. Each closes the viewer first, as Chat does. */
  help?: (picture: string) => void;
  bug?: (picture: string) => void;
  /** Chat and Ask Help wait for an annotation: the image alone has nothing to say about itself. */
  requiresAnnotationToChat?: boolean;
  /** Records the area this image was taken from as a video, once the viewer has closed. */
  video?: () => void;
}

/** What Get support sends, said before the press that sends it. */
export const SUPPORT_TITLE = "Get support: sends this picture and its text to Yoke's support team";
/** Pages drawn per request; the next ones come as the person scrolls near the end. */
const BATCH = 4;
/** How far below the view the next pages start loading. */
const AHEAD = "1200px";
/** The maximum URL accepted by the native open_url command. */
const MAX_OPEN_URL = 4096;

interface Pages {
  total: number;
  pages: string[];
}
type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The backend and who this window is in the project on screen. */
let backend = async (): Promise<{ call: Call; host: boolean }> => {
  const [app, { roleIn }] = await Promise.all([import("../app"), import("../role")]);
  return { call: app.call as Call, host: roleIn(app.state.selected) === "host" };
};
/** Test hook: where PDF pages and native viewer actions go. */
export function useViewerBackend(b: typeof backend) {
  backend = b;
}

/** What a picture opened without actions of its own offers: Copy and Download, beside Sketch and Share. */
function plainActions({ name, picture: original, from }: Viewed): ViewerActions {
  // A caption can hold what a file name can't, or be longer than one may be.
  const file = [...name.replace(NAMED, "").replace(/[/\\:\s]+/g, " ").trim()].slice(0, 60).join("") || "Image";
  return {
    copy: copyPicture,
    async download(picture) {
      if (from && picture === original) {
        const { project, ...kept } = from;
        const { call } = await backend();
        const [saved] = await call<string[]>("picture_download", { id: project, pictures: [{ name: name.trim() || "Image", data: picture, ...kept }] });
        return `Saved ${saved} to Downloads.`;
      }
      const [{ call }, png] = await Promise.all([backend(), asPngBase64(picture)]);
      return (await call<string | null>("canvas_export", { name: `${file}.png`, png })) !== null;
    },
  };
}

/** Show `v` large; Escape, Close or a click outside it closes it and gives focus back to `opener`
 *  (or to what it returns then, for an opener a redraw may have replaced). When the opener's message
 *  has more pictures, arrows and the Left and Right keys go to them. `step`: opened by one of those,
 *  so it takes the place of the picture on screen, unless the step is no longer wanted. */
export function openViewer(v: Viewed, opener?: HTMLElement | null | (() => HTMLElement | null), actions: ViewerActions = plainActions(v), step: Step | null = null): HTMLElement | null {
  if (step ? !wanted(step) : document.querySelector(".image-scrim")) return null;
  const label = v.pdf ? "Close PDF" : "Close image";
  const close = h("button", { type: "button", class: "btn viewer-close", "aria-label": label }, "Close");
  const detail = h("span", { class: "viewer-detail" }, v.pdf ? "PDF" : "");
  const edit = v.edit ? button("Edit sketch", () => { shut(); v.edit!(); }, "btn viewer-edit") : null;
  const head = h("div", { class: "viewer-head" }, h("span", { class: "viewer-name", title: v.name }, v.name), detail, edit, close);
  const first = h("img", { src: v.picture, alt: v.pdf ? `${v.name}, page 1` : v.name }) as HTMLImageElement;
  const body = v.pdf
    ? h("div", { class: "viewer-pages", tabindex: "0", role: "region", "aria-label": `${v.name}, pages` }, first)
    : first;
  const note = h("p", { class: "viewer-note", role: "status" });
  /** The pictures that exist somewhere besides this viewer: the one it opened with, and any copied,
   *  downloaded or shared since. */
  const kept = new Set([first.src]);
  const keep = (picture: string) => void kept.add(picture);
  const share = !v.pdf && !browserGuest && isShareableImage(v.picture) ? shareActions(first, note, keep) : null;
  const tools = !v.pdf ? imageActions(actions, first, note, startAnnotation, () => shut(), keep, share?.trigger) : null;
  const bar = tools?.bar;
  note.hidden = !bar;
  const under = v.extra?.(() => shut());
  const dialog = h("div", { class: v.pdf ? "image-dialog viewer pdf" : "image-dialog viewer", role: "dialog", "aria-modal": "true", "aria-label": v.name }, head, body, bar, share?.panel, under, note);
  const scrim = h("div", { class: "image-scrim" }, dialog);
  const zoom = v.pdf ? null : zoomable(first, dialog, scrim, () => {
    if (!share || share.panel.hidden) return false;
    share.dismiss(share.panel.contains(document.activeElement));
    return true;
  });
  let watcher: IntersectionObserver | null = null;
  let annotation: ReturnType<typeof createViewerAnnotation> | null = null;
  const say = (message: string) => { note.textContent = message; };

  function startAnnotation() {
    if (!tools || annotation) return;
    share?.dismiss(false);
    zoom?.reset();
    first.hidden = tools.bar.hidden = true;
    annotation = createViewerAnnotation(first, finishAnnotation, say);
    dialog.insertBefore(annotation.el, note);
    annotation.mount();
  }

  function finishAnnotation(picture?: string) {
    const finished = annotation;
    if (!tools || !finished) return;
    annotation = null;
    finished.dispose();
    finished.el.remove();
    if (picture) first.src = picture;
    first.hidden = tools.bar.hidden = false;
    tools.updateChat();
    tools.annotate.focus();
  }

  let closed = false;
  let scrolled = 0;
  const steps = joinSteps(typeof opener === "function" ? opener() : opener ?? null, {
    park: () => {
      scrolled = body.scrollTop;
      document.removeEventListener("keydown", key, true);
      scrim.remove();
    },
    resume: () => show(),
    loses: () => !!loses(),
  }, step);
  if (steps) {
    detail.before(steps.count);
    head.after(...steps.arrows);
  }
  const show = () => {
    document.addEventListener("keydown", key, true);
    topLayer().append(scrim);
    body.scrollTop = scrolled;
    if (!focusArrow()) close.focus();
  };

  const shut = () => {
    closed = true;
    endSteps();
    document.removeEventListener("keydown", key, true);
    watcher?.disconnect();
    annotation?.dispose();
    annotation = null;
    scrim.remove();
    (typeof opener === "function" ? opener() : opener)?.focus();
  };
  const key = (e: KeyboardEvent) => {
    // Removed some other way (the window redrawn under it): its editor and the pictures put aside go at the next key.
    if (!scrim.isConnected) {
      annotation?.dispose();
      annotation = null;
      closed = true;
      endSteps();
      return document.removeEventListener("keydown", key, true);
    }
    // Not behind a question asked over it.
    if (steps && !annotation && topModal() === dialog && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      // In the caption, or a blog's title, they move the caret.
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      steps.step(e.key === "ArrowLeft" ? -1 : 1);
    }
  };
  close.addEventListener("click", shut);
  const annotated = () => !!annotation?.changed();
  const discard = { title: "Discard your annotation?", detail: "The image stays as it was.", yes: "Discard" };
  /** Whether the picture carries an annotation, applied with Done, that is nowhere else. */
  const onlyHere = () => !v.pdf && !kept.has(first.src) && !share?.drafted(first.src);
  /** What to ask before this picture goes, when that loses something. */
  const loses = () => (annotated() ? discard
    : onlyHere() ? { title: "Discard your annotated image?", detail: "It hasn't been copied, downloaded or shared yet.", yes: "Discard" }
    : typedIn(scrim) ? { title: "Discard what you typed?", detail: "Closing this now loses it.", yes: "Discard" } : null);
  dismissible(scrim, {
    close: shut,
    unsaved: () => !!loses() || asideLoses(),
    question: () => {
      // A picture on its way would open over the question.
      cancelStep();
      const here = loses();
      if (here && asideLoses()) return { title: "Discard your work on these pictures?", detail: "Closing this now loses what you typed or drew here and on another picture.", yes: "Discard" };
      return here ?? { title: "Discard your work on another picture?", detail: "Closing this now loses what you typed or drew there.", yes: "Discard" };
    },
    // Escape ends annotating, or closes Share's options, before it closes the viewer.
    inner: () => {
      if (annotated()) confirmDialog({ ...discard, from: document.activeElement as HTMLElement | null, act: () => finishAnnotation() });
      else if (annotation) finishAnnotation();
      else if (share && !share.panel.hidden) share.dismiss();
      else return false;
      return true;
    },
    keepsEscape: (at) => !!annotation?.keepsEscape(at),
  });
  // A caption being typed, or a control just pressed, isn't left for a picture that arrives meanwhile.
  dialog.addEventListener("input", cancelStep);
  dialog.addEventListener("click", (e) => {
    const pressed = e.target instanceof Element ? e.target.closest("button") : null;
    if (pressed && !pressed.matches(".viewer-step")) cancelStep();
  }, true);
  // Focus stays in the viewer, including the active editor, Share options or PDF pages.
  const buttons = [...(tools?.buttons ?? []), ...(zoom?.buttons ?? [])];
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.defaultPrevented) return;
    e.preventDefault();
    const arrows = steps?.arrows.filter((arrow) => !arrow.hidden) ?? [];
    const stops = annotation ? [close, ...[...annotation.el.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, [tabindex]",
    )].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length)] :
      v.pdf ? [close, ...arrows, body] : [...(edit ? [edit] : []), close, ...arrows, ...buttons.flatMap((tool) =>
        share && !share.panel.hidden && tool === share.trigger ? [tool, ...share.controls().filter((control) => !(control as HTMLButtonElement).disabled && !control.closest("[hidden]"))] : [tool],
      ), ...(under?.isConnected && (!share || share.panel.hidden) ? under.querySelectorAll<HTMLElement>("a, button") : [])];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length;
    stops[next].focus();
  });
  if (share) dialog.addEventListener("click", (e) => {
    if (share.panel.hidden || !(e.target instanceof Node)) return;
    if (!share.trigger.contains(e.target) && !share.panel.contains(e.target)) {
      share.dismiss(share.panel.contains(document.activeElement));
    }
  });
  show();
  if (v.pdf) void showPages(v, body, detail, note, () => !closed, (w) => (watcher = w));
  return scrim;
}

function imageActions(actions: ViewerActions, image: HTMLImageElement, note: HTMLElement, startAnnotation: () => void, close: () => void, keep: (picture: string) => void, share?: HTMLButtonElement) {
  let busy = false;
  const run = async (act: () => Promise<boolean | string>, success: string, failure: string) => {
    if (busy) return;
    busy = true;
    const controls = [copy, download, annotate];
    for (const button of controls) button.setAttribute("aria-disabled", "true");
    note.textContent = "";
    try {
      const done = await act();
      if (done) note.textContent = done === true ? success : done;
    } catch {
      note.textContent = failure;
    } finally {
      busy = false;
      for (const button of controls) button.removeAttribute("aria-disabled");
    }
  };
  const copy = iconButton(Copy, "Copy", () => void run(async () => {
    const picture = image.src;
    await actions.copy(picture);
    keep(picture);
    return true;
  }, "Image copied.", "Couldn't copy the image. Try again."), "viewer-action");
  const download = iconButton(Download, "Download", () => void run(async () => {
    const picture = image.src;
    const saved = await actions.download(picture);
    if (saved) keep(picture);
    return saved;
  }, "Image saved.", "Couldn't save the image. Try again."), "viewer-action");
  const annotate = iconButton(SketchPencilIcon, "Sketch", () => { if (!busy) startAnnotation(); }, "viewer-action");
  const original = image.src;
  const canChat = () => !actions.requiresAnnotationToChat || image.src !== original;
  let left = false;
  /** A button that closes the viewer, then hands the image on, once. */
  const leaving = (node: Parameters<typeof iconButton>[0], label: string, act: (picture: string) => void, ready = canChat) => iconButton(node, label, () => {
    if (left || !ready()) return;
    left = true;
    const picture = image.src;
    close();
    act(picture);
  }, "viewer-action");
  const asks = [...(actions.chat ? [leaving(MessageSquare, "Chat", actions.chat)] : []), ...(actions.help ? [leaving(MessageCircleQuestionMark, "Ask Help", actions.help)] : [])];
  // Apart from the rest, since one press sends the picture to Yoke. It needs no words in the image: the picture is the report.
  const support = actions.bug && leaving(LifeBuoy, "Get support", actions.bug, () => !busy);
  if (support) support.title = SUPPORT_TITLE;
  const updateChat = () => {
    const available = canChat();
    const explanation = "No text or labeled items in this selection.";
    for (const b of asks) {
      b.title = available ? b.getAttribute("aria-label")! : explanation;
      if (available) b.removeAttribute("aria-disabled");
      else b.setAttribute("aria-disabled", "true");
    }
    note.textContent = available ? "" : explanation;
  };
  updateChat();
  const video = actions.video && iconButton(ScreenRecordIcon, "Video", () => {
    if (busy) return;
    close();
    actions.video?.();
  }, "viewer-action viewer-video");
  const camera = video && cameraToggle();
  const buttons: HTMLElement[] = [copy, download, annotate, ...(video && camera ? [video, camera.input] : []), ...(share ? [share] : []), ...asks];
  const main = h("div", { class: "viewer-actions", role: "group", "aria-label": "Image actions" }, ...buttons.map((b) => (b === camera?.input ? camera.el : b)));
  const bar = support
    ? h("div", { class: "viewer-action-groups" }, main, h("div", { class: "viewer-support", role: "group", "aria-label": "Support" }, support))
    : main;
  return { bar, buttons: [...buttons, ...(support ? [support] : [])], annotate, updateChat };
}

function shareActions(image: HTMLImageElement, note: HTMLElement, keep: (picture: string) => void) {
  const panel = h("div", { class: "viewer-share-options", id: "viewer-share-options", role: "group", "aria-label": "Share image", hidden: "" });
  const caption = h("textarea", { rows: "2", "aria-label": "Caption", placeholder: "Add a caption…" });
  const captionField = h("div", { class: "viewer-share-caption" }, caption);
  let busy = false;
  const trigger = iconButton(ShareBoxIcon, "Share", () => {
    if (busy) return;
    if (!panel.hidden) {
      dismiss();
      return;
    }
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    controls()[0].focus();
    void blogs.load();
  }, "viewer-action");
  trigger.setAttribute("aria-controls", panel.id);
  trigger.setAttribute("aria-expanded", "false");

  function dismiss(focus = true) {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }

  const run = async (action: (picture: string) => Promise<string>, failure: string, keepOpen = false) => {
    if (busy) return;
    busy = true;
    if (!keepOpen) dismiss();
    trigger.setAttribute("aria-disabled", "true");
    note.textContent = "";
    try {
      const picture = image.src;
      if (!isShareableImage(picture)) throw new Error("The image changed.");
      note.textContent = await action(picture);
    } catch (error) {
      note.textContent = (error as { kind?: string } | null)?.kind === "stopped"
        ? "Resume Yoke to share this image." : failure;
    } finally {
      busy = false;
      trigger.removeAttribute("aria-disabled");
    }
  };

  /** A site's logo over its name. */
  const site = (logo: Icon, name: string) => [h("span", { class: `viewer-share-logo viewer-share-${name.toLowerCase()}` }, icon(logo, 20)), name];

  /** No site takes a picture from a link, so it goes on the clipboard, and a panel over the browser
   *  says how to add it. `prefill`: the site takes the caption from its link. */
  const open = (logo: Icon, name: "X" | "LinkedIn" | "Facebook", base: string, prefill: boolean) => button(site(logo, name), () => void run(async (picture) => {
    const text = caption.value;
    const hasCaption = !!text.trim();
    try {
      await copyDisplayedImage(image, picture);
    } catch {
      return `Couldn't copy the picture, so ${name} wasn't opened. Try again.`;
    }
    keep(picture);
    // Closing the viewer, or starting a sketch, while the picture is copied calls the browser off.
    if (!image.isConnected || image.hidden || image.src !== picture) return "";
    const link = new URL(base);
    // Yoke pastes only in the post with this mark, never in another draft. LinkedIn takes no paste.
    if (name !== "LinkedIn") link.hash = `yoke-${crypto.randomUUID().slice(0, 8)}`;
    const bare = link.href;
    if (prefill && hasCaption) link.searchParams.set("text", text);
    const fits = link.href.length <= MAX_OPEN_URL;
    const url = fits ? link.href : bare;
    const { call } = await backend();
    try {
      await call("open_url", { url });
    } catch {
      return `Picture copied, but ${name} couldn't be opened. Try again.`;
    }
    // What the link carries is in the post already, so the panel gets only a caption still to add.
    const left = prefill && fits ? "" : text;
    const shown = await call("share_hint", { site: name, picture, caption: left, url }).then(() => true, () => false);
    if (shown) return "Picture copied. The small Yoke panel over your browser says what's next.";
    // LinkedIn takes no pasted picture, and only the panel puts it on the clipboard as a file.
    if (name === "LinkedIn") return "LinkedIn is open. Download the picture here, then add it with the picture icon there.";
    return `Picture copied. Press ⌘V in your post on ${name}.${left.trim() ? " Then use Copy caption for your caption." : ""}`;
  }, `Couldn't open ${name}. Try again.`));

  const native = button([icon(Share), "macOS"], () => void run(async (picture) => {
    const { left, top, right, bottom } = trigger.getBoundingClientRect();
    const { call } = await backend();
    await call("share_image", { picture, caption: caption.value, rect: { left, top, right, bottom } });
    keep(picture);
    return "";
  }, "Couldn't open the macOS share sheet. Try again."));
  const copyCaption = button("Copy caption", () => void run(async () => {
    await writeClipboard(caption.value);
    return "Caption copied.";
  }, "Couldn't copy the caption. Try again.", true));
  copyCaption.disabled = true;
  caption.addEventListener("input", () => { copyCaption.disabled = !caption.value.trim(); });
  const destinations = [
    open(XLogo, "X", "https://x.com/intent/tweet", true),
    open(LinkedInLogo, "LinkedIn", "https://www.linkedin.com/feed/?shareActive=true", true),
    open(FacebookLogo, "Facebook", "https://www.facebook.com/post/create", false),
  ];
  for (const destination of destinations) destination.title = "Copies the picture too";
  native.title = "Share via macOS";
  const copyImage = button([icon(Copy), "Copy image"], () => void run(async (picture) => {
    await copyDisplayedImage(image, picture);
    keep(picture);
    return "Image copied.";
  }, "Couldn't copy the image. Try again."));
  const blogs = blogShare(caption, captionField, async () => (await backend()).call, run);
  // Read on each use, since the blogs' controls arrive once their list is read.
  const controls = (): HTMLElement[] => [copyImage, native, ...destinations, blog, ...blogs.controls, caption, copyCaption];
  const blog = button(site(NotebookPen, "Blog"), () => {
    blogs.show(blogs.section.hidden);
    blog.setAttribute("aria-expanded", String(!blogs.section.hidden));
  });
  blog.title = "Save a draft on your blog";
  blog.setAttribute("aria-expanded", "false");
  panel.append(
    h("div", { class: "viewer-share-quick" }, copyImage, native),
    h("div", { class: "viewer-share-sites" }, ...destinations, blog),
    blogs.section, captionField,
    h("div", { class: "viewer-share-foot" }, copyCaption, h("span", {}, "Optional")),
  );
  return { trigger, panel, controls, dismiss, drafted: blogs.drafted };
}

/** Fill `pages` with the PDF's pages, a batch at a time as the end comes near. The first page
 *  shows the picture kept of it until its sharper copy arrives. */
async function showPages(v: Viewed, pages: HTMLElement, detail: HTMLElement, note: HTMLElement, open: () => boolean, watch: (w: IntersectionObserver) => void) {
  let shown = 1;
  let total = 1;
  /** Says how much of the PDF is showing, and why not the rest. */
  const partial = (why: string) => {
    note.textContent = `${shown === 1 ? "Showing the first page only." : `Showing pages 1–${shown} of ${total}.`} ${why}`;
    note.hidden = false;
  };
  const failed = (e: unknown) => partial((e as { message?: string }).message ?? String(e));
  const path = v.pdf?.path;
  if (!path) return partial("The PDF isn't on this Mac.");
  const { call, host } = await backend();
  if (!open()) return;
  if (!host) return partial(callOwner("The PDF is on the project owner's Mac."));
  let loading = false;
  const more = h("div", { class: "viewer-more", "aria-hidden": "true" });
  const add = (got: Pages) => {
    total = got.total;
    for (const src of got.pages) pages.insertBefore(h("img", { src, alt: `${v.name}, page ${++shown}` }), more);
    if (shown >= total) more.remove();
    else if (!got.pages.length) {
      more.remove();
      partial("The rest couldn't be drawn.");
    }
  };
  const load = async () => {
    if (loading || more.parentNode !== pages) return;
    loading = true;
    try {
      const got = await call<Pages>("pdf_pages", { path, from: shown, count: BATCH });
      if (open()) add(got);
    } catch (e) {
      more.remove();
      if (open()) failed(e);
    } finally {
      loading = false;
    }
  };
  pages.append(more);
  try {
    const got = await call<Pages>("pdf_pages", { path, from: 0, count: BATCH });
    if (!open()) return;
    detail.textContent = got.total === 1 ? "PDF · 1 page" : `PDF · ${got.total} pages`;
    const [first, ...rest] = got.pages;
    if (first) pages.querySelector("img")?.setAttribute("src", first);
    add({ total: got.total, pages: first ? rest : [] });
  } catch (e) {
    more.remove();
    return failed(e);
  }
  // Still wanted while the viewer is put aside for another picture.
  if (!open() || more.parentNode !== pages) return;
  if (typeof IntersectionObserver === "undefined") return void load();
  const w = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) void load().then(() => {
      // Still in view once the batch is in (short pages): ask for the next one.
      const r = more.getBoundingClientRect();
      const box = pages.getBoundingClientRect();
      if (more.isConnected && r.top < box.bottom + 1200) void load();
    });
  }, { root: pages, rootMargin: AHEAD });
  w.observe(more);
  watch(w);
}
