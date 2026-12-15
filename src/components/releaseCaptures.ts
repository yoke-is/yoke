// Real app captures for one release's What's new, taken from dev/mock.html with synthetic data
// by scripts/screenshots/release-features.mjs. Only the release being cut keeps images here.
import { h } from "../dom";

/** One note of a feature's walkthrough, and the point it is about, in percent of the picture. */
export interface Step {
  text: string;
  x: number;
  y: number;
}

/** An image's demo id (the bullet's `<!-- demo:ID -->`), its file, its description and its notes. */
export interface Capture {
  id: string;
  src: string;
  alt: string;
  steps?: Step[];
}

export interface Captures {
  /** The release these images show, without a leading v; "" when none is bundled. */
  version: string;
  images: Capture[];
}

interface Manifest {
  version: string;
  images: { id: string; file: string; alt: string; steps?: Step[] }[];
}

const manifests = import.meta.glob<Manifest>("../assets/whats-new/release/captures.json", { eager: true, import: "default" });
const files = import.meta.glob<string>("../assets/whats-new/release/*.png", { eager: true, query: "?url", import: "default" });

function bundled(): Captures {
  const m = Object.values(manifests)[0] ?? { version: "", images: [] };
  return {
    version: m.version,
    images: m.images.flatMap((i) => {
      const src = files[`../assets/whats-new/release/${i.file}`];
      return src ? [{ id: i.id, src, alt: i.alt, steps: i.steps }] : [];
    }),
  };
}

export const BUNDLED_CAPTURES: Captures = bundled();

/** The capture for a bullet's demo id, only in the release it was taken for. */
export function captureFor(captures: Captures, version: string | undefined, id: string): Capture | null {
  if (!captures.version || version?.replace(/^v/, "") !== captures.version) return null;
  return captures.images.find((i) => i.id === id) ?? null;
}

export function captureScene(image: Capture): HTMLElement {
  return h(
    "div",
    { class: "demo-scene demo-capture", "data-capture": image.id, "aria-label": image.alt },
    h("img", { src: image.src, alt: image.alt, width: "320", height: "180" }),
  );
}
