// Share > blogs: save the shown picture with a post as a draft on the person's connected blogs.
// Ticking a blog swaps the plain caption for a rich-text editor; the social buttons keep getting
// its words as plain text. Yoke only saves drafts: publishing stays on the blog.
import { button, h } from "../dom";
import { plainText, richTextHtml, textToParagraphs } from "../blogShareLogic";
import type { Call } from "../settings";
import { holdsUnsaved } from "./dismiss";

export interface Blog {
  id: string;
  name: string;
  url: string;
  can_undo: boolean;
}

interface Drafted {
  content?: string;
  preview?: string;
  undo?: string;
}

type Run = (action: (picture: string) => Promise<string>, failure: string, keepOpen?: boolean) => Promise<void>;

function format(label: string, command: string, editor: HTMLElement): HTMLButtonElement {
  const b = button(label, () => {
    editor.focus();
    document.execCommand(command);
    editor.dispatchEvent(new Event("input"));
  }, "blog-format");
  // Keep the selection in the editor while the button is pressed.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  return b;
}

/** The blogs part of the Share panel. `caption` stays the source of the plain text. */
export function blogShare(caption: HTMLTextAreaElement, captionField: HTMLElement, call: () => Promise<Call>, run: Run) {
  const section = h("div", { class: "viewer-share-blogs", hidden: "" });
  const controls: HTMLElement[] = [];
  const title = h("input", { type: "text", maxlength: "300", "aria-label": "Post title", placeholder: "Title" });
  const editor = h("div", { class: "blog-editor", contenteditable: "true", role: "textbox", "aria-multiline": "true", "aria-label": "Post" });
  const tools = h("div", { class: "blog-format-bar", role: "toolbar", "aria-label": "Formatting" },
    format("Bold", "bold", editor), format("Italic", "italic", editor), format("List", "insertUnorderedList", editor));
  const compose = h("div", { class: "blog-compose", hidden: "" }, h("label", { class: "blog-title" }, "Title", title), tools, editor);
  const result = h("div", { class: "blog-result", "aria-live": "polite" });
  let boxes: { blog: Blog; box: HTMLInputElement }[] = [];
  /** The post each blog already has a draft of, so a second press doesn't save it there twice. */
  const savedAs = new Map<string, string>();
  /** What each draft still on a blog holds. */
  const drafts = new Set<{ post: string; words: string; picture: string }>();
  const picked = () => boxes.filter((b) => b.box.checked).map((b) => b.blog);

  editor.addEventListener("input", () => {
    caption.value = plainText(editor);
    caption.dispatchEvent(new Event("input"));
    sync();
  });
  title.addEventListener("input", () => sync());

  const save = button("Save draft", () => void run(async (picture) => {
    const html = richTextHtml(editor);
    const now = post();
    const words = plainText(editor);
    const saved: string[] = [];
    try {
      for (const blog of unsaved()) {
        const drafted = await (await call())<Drafted>("blog_draft", { id: blog.id, title: title.value, html, picture });
        savedAs.set(blog.id, now);
        saved.push(blog.name);
        // A line about a deleted draft gives way; one about a draft still there keeps its Undo.
        result.querySelector(`[data-blog="${CSS.escape(blog.id)}"][data-deleted]`)?.remove();
        const draft = { post: now, words, picture };
        drafts.add(draft);
        result.append(draftRow(blog, drafted, now, () => drafts.delete(draft)));
      }
    } finally {
      sync();
    }
    return `Draft saved on ${saved.join(" and ")}. It isn't published.`;
  }, "Couldn't save the draft. Try again.", true));
  save.disabled = true;

  const post = () => JSON.stringify([title.value, editor.innerHTML]);
  // A draft keeps the words it was saved with; the caption can be changed after, with no blog ticked.
  const plain = (text: string) => text.trim().replace(/\s+/g, " ");
  holdsUnsaved(captionField, () => !!plain(caption.value) && ![...drafts].some((d) => plain(d.words) === plain(caption.value)));
  holdsUnsaved(compose, () => !!title.value.trim() && ![...drafts].some((d) => d.post === post()));
  const unsaved = () => picked().filter((b) => savedAs.get(b.id) !== post());

  function sync() {
    const any = picked().length > 0;
    // A post already written keeps its formatting when a blog is ticked again.
    if (any && compose.hidden && !editor.textContent?.trim()) editor.replaceChildren(...textToParagraphs(caption.value));
    compose.hidden = !any;
    captionField.hidden = any;
    save.hidden = !any;
    save.disabled = !any || !title.value.trim() || unsaved().length === 0;
  }

  /** Show or hide the blogs. Hiding unticks them: a ticked blog keeps the caption in its editor, which hides too. */
  function show(on: boolean) {
    section.hidden = !on;
    if (on) return;
    for (const { box } of boxes) box.checked = false;
    sync();
  }

  /** A line for a saved draft; `key` is the post it holds, and `deleted` hears when Undo deletes it. */
  function draftRow(blog: Blog, drafted: Drafted, key: string, deleted: () => void): HTMLElement {
    const row = h("p", { "data-blog": blog.id }, `Draft on ${blog.name}.`);
    if (drafted.preview) row.append(" ", button("Open draft", () => void run(async () => {
      await (await call())("open_url", { url: drafted.preview });
      return "";
    }, "Couldn't open the draft. Try again.", true)));
    if (drafted.undo && drafted.content) {
      const undo: HTMLButtonElement = button("Undo", () => void run(async () => {
        undo.disabled = true;
        try {
          await (await call())("blog_undo", { id: blog.id, content: drafted.content });
        } finally {
          undo.disabled = false;
        }
        deleted();
        // Only deleting the draft of the post on screen lets that post be saved there again.
        if (savedAs.get(blog.id) === key) savedAs.delete(blog.id);
        sync();
        row.replaceChildren(`Draft on ${blog.name} deleted.`);
        row.dataset.deleted = "";
        return "";
      }, `Couldn't delete the draft on ${blog.name}. Try again.`, true));
      row.append(" ", undo);
    } else row.append(` Delete it on ${blog.name} if you don't want it.`);
    return row;
  }

  async function load() {
    let blogs: Blog[];
    try {
      const read = await (await call())<Blog[] | null>("blog_list");
      blogs = Array.isArray(read) ? read : [];
    } catch {
      boxes = [];
      section.replaceChildren(h("p", { class: "help" }, "Couldn't read your connected blogs."));
      controls.splice(0, controls.length);
      sync();
      return;
    }
    const before = new Set(picked().map((b) => b.id));
    boxes = blogs.map((blog) => {
      const box = h("input", { type: "checkbox" });
      box.checked = before.has(blog.id);
      box.addEventListener("change", sync);
      return { blog, box };
    });
    controls.splice(0, controls.length, ...boxes.map((b) => b.box), title, editor, save);
    section.replaceChildren(
      ...(boxes.length
        ? [h("div", { class: "blog-picks", role: "group", "aria-label": "Blogs" }, ...boxes.map(({ blog, box }) => h("label", {}, box, `Draft on ${blog.name}`))), compose, save, result]
        : [h("p", { class: "help" }, "Connect a blog in Settings → Blogs to save a draft there.")]),
    );
    sync();
  }

  return { section, controls, load, show, drafted: (picture: string) => [...drafts].some((d) => d.picture === picture) };
}
