// A link in a message to a document in the project's folder. On the Mac that runs the project it
// opens the document over the window; the core decides which files that may be (document.rs). To
// a guest it is only a label: the file is on someone else's Mac, and Yoke hasn't sent it to them.
import { FileText, X } from "lucide";
import { h, type Child } from "../dom";
import { plainSentence } from "../logic";
import { icon, iconButton } from "./icons";
import { modal } from "./modal";
import "../pastedPill.css";
import "./docLink.css";

type Call = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

interface Document {
  name: string;
  text: string;
}

export interface DocOpener {
  call: Call;
  project: string;
  guest: boolean;
}

export function docLink(path: string, children: Child[], o: DocOpener): HTMLElement {
  if (o.guest) return h("span", { class: "doc-unshared" }, ...children, h("span", { class: "doc-note" }, " (not shared with you)"));
  const a = h("a", { role: "link", tabindex: "0", title: path, "aria-haspopup": "dialog" }, ...children);
  const open = (e: Event) => {
    e.preventDefault();
    showDocument(path, a, o);
  };
  a.addEventListener("click", open);
  a.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open(e);
  });
  return a;
}

/** Loaded when a document opens: markdownView draws these links, so it imports this file. */
async function markdownOf(text: string, scope: string, project: string, folder: string): Promise<HTMLElement[]> {
  const { markdown } = await import("./markdownView");
  return markdown(text, undefined, undefined, scope, undefined, project, undefined, false, folder);
}

function showDocument(path: string, from: HTMLElement, o: DocOpener) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const close = () => {
    release();
    scrim.remove();
  };
  const dismiss = iconButton(X, "Close", close, "doc-close");
  const body = h("div", { class: "doc-body", tabindex: "0", role: "region", "aria-label": `${name}, text` }, h("p", { role: "status" }, "Opening…"));
  const dialog = h("div", { class: "doc-dialog", "aria-label": name },
    h("div", { class: "doc-head" }, icon(FileText, 18), h("h2", { title: path }, name), dismiss), body);
  const scrim = h("div", { class: "doc-scrim" }, dialog);
  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) close();
  });
  const release = modal(dialog, { escape: close, from, close: dismiss });
  document.body.append(scrim);
  dismiss.focus();
  o.call("document_read", { id: o.project, path }).then(async (got) => {
    const doc = got as Document;
    return /\.(?:md|markdown)$/i.test(doc.name) ? markdownOf(doc.text, `doc:${o.project}:${path}`, o.project, path.slice(0, path.lastIndexOf("/") + 1)) : [h("pre", {}, doc.text)];
  }).then(
    (drawn) => {
      if (scrim.isConnected) body.replaceChildren(...drawn);
    },
    (err) => {
      if (scrim.isConnected) body.replaceChildren(h("p", { role: "alert" }, plainSentence(o.call, err, { from: "this Mac", failed: "Yoke couldn't open this document." })));
    },
  );
}
