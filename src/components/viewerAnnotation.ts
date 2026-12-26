import { blobToBase64, PNG_URL } from "../base64";
import { canvasKeepsEscape, loadAdapter, type CanvasEditor } from "../canvas/adapter";
import { button, h } from "../dom";
import { annotationScene } from "../imageFeedbackLogic";
import "./viewerAnnotation.css";

/** Edit the viewer's image locally and hand back a PNG when the person presses Done. */
export function createViewerAnnotation(
  image: HTMLImageElement,
  complete: (picture?: string) => void,
  say: (message: string) => void,
) {
  const host = h("div", { class: "canvas-host" });
  const cancel = button("Cancel", () => complete(), "btn");
  const done = button("Done", () => void save(), "btn primary");
  done.disabled = true;
  const el = h("section", { class: "viewer-annotation", "aria-label": "Annotate image" },
    host, h("div", { class: "viewer-annotation-actions" }, cancel, done));

  let editor: CanvasEditor | undefined;
  let disposed = false;
  let changed = false;
  const active = () => !disposed && el.isConnected;

  async function load() {
    cancel.focus();
    say("Opening the canvas…");
    try {
      const [adapter] = await Promise.all([loadAdapter(), image.decode()]);
      if (!active()) return;
      const scene = annotationScene(image.src, image.naturalWidth, image.naturalHeight);
      editor = adapter.mount(host, scene, () => { changed = true; });
    } catch {
      if (!active()) return;
      complete();
      say("Couldn't open that image to annotate.");
      return;
    }
    done.disabled = false;
    say("");
  }

  async function save() {
    if (!active() || !editor || done.disabled) return;
    done.disabled = cancel.disabled = host.inert = true;
    say("Applying annotation…");
    let png: string;
    try {
      png = await blobToBase64(await editor.toPng());
    } catch {
      if (!active()) return;
      say("Couldn't apply the annotation. Try again.");
      done.disabled = cancel.disabled = host.inert = false;
      done.focus();
      return;
    }
    if (active()) complete(PNG_URL + png);
  }

  return {
    el,
    /** Whether the person has drawn anything. */
    changed: () => changed,
    /** Whether Escape pressed at `at` is the canvas's. */
    keepsEscape: (at: Element) => canvasKeepsEscape(host, editor, at),
    mount() { void load(); },
    dispose() {
      disposed = true;
      const mounted = editor;
      editor = undefined;
      mounted?.destroy();
    },
  };
}
