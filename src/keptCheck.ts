// Development and tests only: whether a message kept from an earlier redraw still shows what making it
// again would.

/** Parts the page changes by itself once a message is drawn. */
const ITS_OWN = ".copy, .picture-copy, .listen-button, .listen-notice, .reaction-picker, .msg-menu > .items, .message-media > .message-image, .media-missing, .attach-thumb, .page-tools, .page-status, .lib-audio-play, .lib-audio-player";

function shown(nodes: Node[]): string {
  return nodes.map((n) => {
    const el = n.cloneNode(true) as Element;
    for (const x of el.querySelectorAll(ITS_OWN)) x.remove();
    // A picture's download marks its buttons while it runs.
    for (const x of el.querySelectorAll("[data-saves]")) x.removeAttribute("aria-disabled");
    // A number becomes a pull request's pill, and that says its state, once GitHub has answered.
    for (const x of el.querySelectorAll(".pr-pill")) x.replaceWith(x.querySelector(".pr-label")!.textContent!);
    for (const x of [el, ...el.querySelectorAll("*")]) {
      x.classList.remove("shown", "loading", "missing", "page-live");
      if (!x.classList.length) x.removeAttribute("class");
      for (const name of ["tabindex", "open"]) x.removeAttribute(name);
    }
    return el.outerHTML;
  }).join("");
}

/** Throws when kept `nodes` don't show what drawing message `id` again (`fresh`) does. */
export function mustMatch(id: string, nodes: Node[], fresh: Node[]) {
  const [had, now] = [shown(nodes), shown(fresh)];
  if (had !== now) throw new Error(`Kept message ${id} is out of date.\nKept:  ${had}\nDrawn: ${now}`);
}
