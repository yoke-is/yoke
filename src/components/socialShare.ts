import { button, h } from "../dom";
import type { Call } from "../settings";

export interface XConnection {
  available: boolean;
  username: string | null;
}

interface XPost {
  id: string;
  url: string;
}

/** Backend kinds give people a next step without exposing IPC or provider errors. */
function socialProblem(error: unknown, fallback: string) {
  const { kind, message } = (error ?? {}) as { kind?: string; message?: unknown };
  if (kind === "social" && typeof message === "string" && message) return message;
  if (kind === "stopped") return "Resume Yoke to continue.";
  if (kind === "account_changed") return "The signed-in account changed. Open Share again.";
  return fallback;
}

export function socialAccountsSection(call: Call) {
  const status = h("p", { class: "help", role: "status" }, "Checking X…");
  const action = button("Connect X", () => void change(), "btn");
  action.hidden = true;
  const row = h("div", { class: "row" }, action);
  const section = h("section", {}, h("h2", {}, "Social accounts"), status, row);
  let connection: XConnection | undefined;
  let busy = false;
  const show = (next: XConnection | undefined) => {
    connection = next;
    action.hidden = !next?.available;
    action.textContent = next?.username ? "Disconnect X" : "Connect X";
    status.textContent = !next ? "Couldn't check the X connection."
      : next.username ? `Connected to X as @${next.username}.`
      : next.available ? "Connect an X account to share images from Yoke." : "X sharing is unavailable in this build.";
  };
  async function change() {
    if (busy || !connection?.available) return;
    busy = true;
    action.disabled = true;
    const disconnect = !!connection.username;
    status.textContent = disconnect ? "Disconnecting X…" : "Finish connecting X in your browser.";
    try {
      show(await call<XConnection>(disconnect ? "social_x_disconnect" : "social_x_connect"));
    } catch (error) {
      status.textContent = socialProblem(error, disconnect ? "Couldn't disconnect X. Try again." : "Couldn't connect X. Try again.");
    } finally {
      busy = false;
      action.disabled = false;
    }
  }
  void call<XConnection>("social_x_status").then(show, () => show(undefined));
  return section;
}

export function socialShare(getCall: () => Promise<Call>, picture: () => string, openSettings: () => void) {
  const panel = h("section", { id: "image-share", class: "viewer-share", "aria-labelledby": "image-share-title", tabindex: "-1", hidden: "" });
  const status = h("p", { role: "status" });
  const settings = button("Open Social accounts", openSettings, "btn");
  settings.hidden = true;
  const platform = h("input", { type: "checkbox" });
  const destination = h("label", { class: "viewer-share-destination", hidden: "" }, platform);
  const text = h("textarea", { rows: "3", "aria-label": "Post text" });
  const send = h("button", { type: "submit", class: "btn primary" }, "Send");
  const fields = h("div", { class: "viewer-share-fields", hidden: "" }, text, send);
  const form = h("form", {}, destination, fields);
  const result = h("div", { class: "viewer-share-result", hidden: "" });
  panel.append(h("h2", { id: "image-share-title" }, "Share image"), status, settings, form, result);
  let call: Call | undefined;
  let username: string | null = null;
  let loading = false;
  let busy = false;
  let sent = false;

  const update = () => {
    form.hidden = sent;
    fields.hidden = !platform.checked;
    platform.disabled = busy || sent;
    text.disabled = busy || sent;
    send.disabled = busy || sent || !platform.checked || !text.value.trim();
  };
  platform.addEventListener("change", update);
  text.addEventListener("input", update);
  update();

  const open = async () => {
    panel.hidden = false;
    panel.focus();
    if (sent || loading) return;
    loading = true;
    call = undefined;
    destination.hidden = fields.hidden = settings.hidden = true;
    status.textContent = "Checking connected accounts…";
    try {
      const invoke = await getCall();
      const connection = await invoke<XConnection>("social_x_status");
      call = invoke;
      if (username !== connection.username) platform.checked = false;
      username = connection.username;
      if (username) {
        status.textContent = "";
        destination.replaceChildren(platform, `X (@${username})`);
        destination.hidden = false;
        update();
        if (document.activeElement === panel) platform.focus();
      } else {
        status.textContent = connection.available ? "Connect an account in Settings to share this image." : "X sharing is unavailable in this build.";
        settings.hidden = !connection.available;
      }
    } catch (error) {
      status.textContent = socialProblem(error, "Couldn't check connected accounts. Close Share and try again.");
    } finally {
      loading = false;
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!call || !username || send.disabled) return;
    void publish(call, username);
  });
  async function publish(invoke: Call, expectedUsername: string) {
    busy = true;
    update();
    panel.focus();
    status.textContent = "Sending image and text to X…";
    try {
      const post = await invoke<XPost>("social_x_publish", { picture: picture(), text: text.value, expectedUsername });
      sent = true;
      status.textContent = `Posted to X as @${expectedUsername}.`;
      const openPost = button("View post", () => {
        void invoke("open_url", { url: post.url }).catch(() => { status.textContent = "Couldn't open the post."; });
      }, "btn");
      const undo = button("Undo", () => {
        if (busy) return;
        busy = true;
        undo.disabled = true;
        status.textContent = "Removing the post from X…";
        void invoke("social_x_undo", { id: post.id }).then(() => {
          result.hidden = true;
          status.textContent = "Post removed from X.";
          panel.focus();
        }, (error) => {
          status.textContent = socialProblem(error, "Couldn't confirm removal. Check the post on X.");
          undo.disabled = false;
        }).finally(() => { busy = false; });
      }, "btn");
      result.replaceChildren(openPost, undo);
      result.hidden = false;
    } catch (error) {
      status.textContent = socialProblem(error, "Couldn't confirm that X posted this. Check X before sending again.");
    } finally {
      busy = false;
      update();
    }
  }
  return { panel, open, busy: () => busy };
}
