// A link in an agent's message to a text file in the project's folder. The host's opens the file
// in Yoke, read only; the backend decides which files open. For anyone else it is the file's name,
// marked as not shared.
import { call } from "../app";
import { h } from "../dom";
import type { UiError } from "../logic";
import { openViewer } from "./attachmentViewer";
import { codeBlock } from "./codeSnippet";
import { toast } from "./toast";

export function fileLink(project: string, path: string, label: string): HTMLElement {
  const link = h("button", { type: "button", class: "link file-link", title: `Open ${path}` }, label) as HTMLButtonElement;
  link.addEventListener("click", () => void open(project, path, link));
  return link;
}

/** A linked file this person can't open here, and why. */
export function fileNotOpened(label: string, why: string): HTMLElement {
  return h("span", { class: "file-link none", title: why }, label, h("span", { class: "file-link-note" }, " (file not shared here)"));
}

async function open(project: string, path: string, opener: HTMLButtonElement) {
  if (opener.disabled) return;
  opener.disabled = true;
  try {
    const text = await call<string>("project_file_read", { id: project, path });
    const { markdown } = await import("./markdownView");
    const name = path.split("/").pop() ?? path;
    opener.disabled = false;
    openViewer({ name, picture: "", text: /\.(md|markdown)$/i.test(name) ? markdown(text) : [codeBlock(text)] }, opener);
  } catch (e) {
    // A refusal is worded for the person; anything else isn't.
    toast((e as Partial<UiError>)?.kind === "refused" ? (e as UiError).message : "Yoke couldn't open that file.", { plain: true });
  } finally {
    opener.disabled = false;
  }
}
