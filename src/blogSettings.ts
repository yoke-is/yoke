// Settings > Blogs: connect a blog through its MCP server, so Share can save drafts there.
// The key goes to the Keychain; this screen never shows it again.
import { button, h } from "./dom";
import { settingsHelp } from "./settingsDetails";
import { keptEntry } from "./settingsDrafts";
import type { Call } from "./settings";
import type { Blog } from "./components/blogShare";

function msg(e: unknown): string {
  return e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
}

export function blogSettingsSection(call: Call): HTMLElement {
  const el = h("section", { class: "blogs", "aria-label": "Blogs" });
  const name = h("input", { name: "blog_name", "aria-label": "Blog name", placeholder: "My blog", spellcheck: "false" });
  const url = h("input", { name: "blog_url", type: "url", "aria-label": "MCP address", placeholder: "MCP address, starting with https://", spellcheck: "false" });
  const key = h("input", { name: "blog_key", type: "password", "aria-label": "Key", placeholder: "Key, if the blog needs one", autocomplete: "off" });
  const kept = [keptEntry("blog-name", name), keptEntry("blog-url", url)];
  const list = h("ul", { class: "blog-list" });
  const status = h("p", { class: "help", "aria-live": "polite" });
  let busy = false;

  const connect = button("Connect", () => void (async () => {
    if (busy) return;
    busy = true;
    connect.disabled = true;
    status.textContent = "Checking the blog’s server…";
    try {
      const blog = await call<Blog>("blog_connect", { name: name.value, url: url.value, key: key.value });
      for (const box of kept) box.sent();
      status.textContent = blog.can_undo
        ? `${blog.name} is connected.`
        : `${blog.name} is connected. Its server can’t delete drafts, so Undo won’t be offered for them.`;
    } catch (e) {
      status.textContent = msg(e);
    } finally {
      key.value = "";
      busy = false;
      connect.disabled = false;
      await draw();
    }
  })());

  async function draw() {
    let blogs: Blog[] = [];
    try {
      const read = await call<Blog[] | null>("blog_list");
      blogs = Array.isArray(read) ? read : [];
    } catch (e) {
      status.textContent = msg(e);
    }
    list.replaceChildren(...blogs.map((b) => h("li", {}, h("span", {}, b.name), " ", h("span", { class: "muted" }, b.url), " ",
      button("Disconnect", () => void (async () => {
        try {
          await call("blog_disconnect", { id: b.id });
          status.textContent = `${b.name} is disconnected. Drafts already saved stay on the blog.`;
        } catch (e) {
          status.textContent = msg(e);
        }
        await draw();
      })(), "danger"))));
  }

  el.append(
    h("h2", {}, "Blogs"),
    h("p", { class: "help" }, "Save a shared picture and post as a draft on your own blog."),
    settingsHelp(
      "Yoke connects to a blog through its MCP server. The server must offer upload_image and create_content; with delete_content, Undo deletes a draft Yoke saved. Yoke only saves drafts and never publishes: you publish on the blog.",
      "When you press Save draft in Share, the picture and the post's title and words go to that server, with its key. The blog keeps the picture at its own address, which can be public even while the post is a draft. The key stays in your Mac's Keychain.",
    ),
    list,
    h("div", { class: "blog-connect" }, name, url, key, connect),
    status,
  );
  void draw();
  return el;
}
