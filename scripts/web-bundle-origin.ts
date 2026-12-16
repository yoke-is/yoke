// Excalidraw's standalone cloud services and iframe providers are disabled in Yoke's editor.
// Remove their hardcoded targets from the browser bundle as well. The desktop build keeps its
// upstream bundle, and the post-build check reports any unrecognized target after an upgrade.
import type { Plugin } from "vite";

const disabledCanvasUrls = [
  // Exact quoted literals preserve HelpDialog's regular link to the Excalidraw blog.
  '"https://app.excalidraw.com"',
  '"https://plus.excalidraw.com"',
  '"https://libraries.excalidraw.com"',
  '"https://player.vimeo.com"',
  '"https://www.youtube.com"',
  "https://json.excalidraw.com/api/v2/post/",
  "https://json.excalidraw.com/api/v2/",
  "https://us-central1-excalidraw-room-persistence.cloudfunctions.net/libraries",
  "https://excalidraw-room-persistence.firebaseio.com",
  "https://oss-ai.excalidraw.com",
  "https://oss-collab.excalidraw.com",
  "https://platform.twitter.com/widgets.js",
  "https://embed.reddit.com/widgets.js",
  "https://twitter.com/x/status/",
  "https://reddit.com/r/",
  "https://gist.github.com/",
  "https://www.youtube.com/embed/",
  "https://player.vimeo.com/video/",
  "https://www.figma.com/embed?embed_host=share&url=",
  "https://giphy.com/embed/",
];

export function webBundleOrigins(): Plugin {
  return {
    name: "yoke-web-canvas-origins",
    apply: "build",
    transform(code, id) {
      if (!id.includes("/@excalidraw/excalidraw/dist/")) return;
      let local = code;
      for (const target of disabledCanvasUrls) {
        const replacement = target.startsWith('"') ? '"about:blank"' : "about:blank#";
        local = local.replaceAll(target, replacement);
      }
      return local === code ? null : local;
    },
  };
}
