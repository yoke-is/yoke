// A sketch open over the window. A new one starts blank and is kept only once
// it is added to its task (or epic); one already added loads from the project
// folder. Once added, each edit is saved back, with a picture of it for agents.
// In a room, an added canvas is also shared live (see live.ts).
import "./canvas.css";
import "../components/sketchWorkspace.css";
import { modal } from "../components/modal";
import { loadAdapter, type CanvasAdapter, type CanvasEditor, type CanvasLink } from "./adapter";
import { SaveQueue, type SaveState } from "./canvasLogic";
import { canvasBrief, forAgents, hasDrawing } from "./brief";
import { blobToBase64 } from "../base64";
import { ExportIcon, iconButton } from "../components/icons";
import { isUnconfirmed, plainWords } from "../logic";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type Saved = "skipped" | "linked" | "updated";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

/** A canvas shared with a room (see live.ts). */
export interface LivePanel {
  /** The scene to draw first, as file text, or null for a blank canvas. */
  initial(): Promise<string | null>;
  link: CanvasLink;
  /** False on a guest's Mac: the host keeps the file, so this tab saves nothing. */
  saves: boolean;
  /** `f` hears what went wrong sharing it; returns a function that stops it. */
  problems(f: (message: string) => void): () => void;
  /** Hand this Mac's unsent edits to the room now. */
  flush(): Promise<void>;
  /** How far this window's own edits go, for the host to wait until it has them. */
  drew(): string | undefined;
  close(): void;
}

const SAVED = "Saved in the project folder.";
const ADDING = "Adding…";
const SHARED = "Shared live with the project. The project owner's Mac keeps the file.";
/** A picture for agents: at most this many px on its longer side, which keeps it well under the backend's cap. */
const PICTURE_PX = 2400;
/** A picture that takes longer is skipped: the canvas is kept without one. */
const PICTURE_MS = 10_000;

export interface CanvasOptions {
  /** Says this panel's lines about the project's owner with their name, where the window knows it. */
  words?: (text: string) => string;
  /** Which of the bead's canvases this is. */
  canvas: string;
  /** Already added to the bead: it loads, and each edit saves. A new canvas saves nothing until it is added. */
  attached: boolean;
  /** What the bead is called on the add button: "task" or "epic". */
  kind: string;
  /** It was just added to the bead, which now has a comment naming it. */
  onAttached?: () => void;
  /** Close requested from the workspace controls, through the card's save checks. */
  onClose?: () => void;
  /** "Close without saving" (or "without adding") was pressed. */
  onDiscard?: () => void;
  /** A snapshot was sent to agents, in folder `dir` (with a picture or not): tell the
   *  Concierge, answering whether it was told. Without it there is no Send button. */
  onSent?: (dir: string, picture: boolean) => Promise<boolean>;
  /** Whether the project has no agents to send it to, so there is no Send button. */
  noAgents?: () => boolean;
  /** On a guest's Mac: ask the host to send this canvas to agents, from its own live copy once it
   *  has what this window `drew`. */
  askHost?: (drew?: string) => Promise<void>;
  /** Share: invite someone to the room, landing on this card. Only on the host's added canvas. */
  onShare?: () => void;
  /** Shared with a room: drawn from, and edited into, the room's live canvas. Only an added canvas is. */
  live?: LivePanel | null;
}

export class CanvasPanel {
  readonly el: HTMLElement;
  readonly canvas: string;
  private readonly host = h("div", { class: "canvas-host" });
  private readonly status = h("p", { class: "canvas-status", role: "status" });
  private readonly add: HTMLButtonElement;
  private readonly send: HTMLButtonElement;
  private readonly share = h("button", { type: "button", class: "share-canvas", title: "Invite someone to the project; the link opens on this sketch" }, "Share");
  private readonly exportMenu = h("div", { class: "export-menu", role: "menu", "aria-label": "Export", hidden: "" });
  private readonly exportBox: HTMLElement;
  /** While the Export menu is open, a click anywhere else or Escape closes it. */
  private readonly offMenu = (ev: Event) => {
    const escape = ev instanceof KeyboardEvent && ev.key === "Escape";
    // This Escape is the menu's: the card behind it stays open.
    if (escape) ev.stopPropagation();
    if (escape) this.exportBox.querySelector<HTMLElement>(".export-canvas")?.focus();
    if (escape || (!(ev instanceof KeyboardEvent) && !this.exportBox.contains(ev.target as Node))) this.showExportMenu(false);
  };
  /** An export's save panel is open: another waits for it. */
  private exporting = false;
  /** The scene as drawn now, for Send to agents. */
  private scene: string | null = null;
  private sending: Promise<void> | null = null;
  /** The last Send failed. */
  private sendFailed = false;
  /** Settles when a close is forced, so a Send that never ends can't keep the canvas open. */
  private force: () => void = () => {};
  private readonly forced = new Promise<void>((r) => (this.force = r));
  /** Shown when closing couldn't save: drops the unsaved edit. */
  private readonly discard = h("button", { type: "button", class: "discard", hidden: "" }, "Close without saving");
  private readonly queue: SaveQueue;
  private editor: CanvasEditor | null = null;
  private lib: CanvasAdapter | null = null;
  /** Pictures are written one after another, after the scene each shows. */
  private pictures: Promise<void> = Promise.resolve();
  /** Counts scene saves, so a picture knows when its scene is no longer the latest. */
  private saved = 0;
  private attached: boolean;
  /** The newest scene of a canvas not added yet. */
  private draft: { text: string; empty: boolean } | null = null;
  /** What was drawn when it was saved with nobody able to tell whether the bead links to it. */
  private unlinked: string | null = null;
  private adding = false;
  private readonly live: LivePanel | null;
  /** Stops hearing the room's problems. */
  private readonly unheard: () => void;
  private closed = false;
  private releaseModal: (() => void) | null = null;
  private closing: Promise<boolean> | null = null;
  /** Close even if the last save fails: set even while an earlier close is still saving. */
  private forcing = false;
  /** A last save when the page goes away. Best effort: a webview being torn down may drop the call. */
  private readonly leaving = () => {
    void this.queue.flush();
    void this.live?.flush().catch(() => {});
  };
  /** And when it is hidden, which comes earlier when the app is put away. */
  private readonly hidden = () => {
    if (document.visibilityState === "hidden") this.leaving();
  };

  private readonly words: (text: string) => string;

  constructor(
    readonly bead: string,
    private readonly projectId: string,
    private readonly call: Call,
    head: HTMLElement,
    private readonly opts: CanvasOptions,
    private readonly adapter: () => Promise<CanvasAdapter> = loadAdapter,
  ) {
    this.canvas = opts.canvas;
    this.attached = opts.attached;
    this.live = opts.live ?? null;
    this.words = opts.words ?? ((text) => text);
    this.status.textContent = this.live && !this.live.saves ? this.words(SHARED) : this.attached ? SAVED : "";
    this.unheard = this.live?.problems((m) => this.say(m)) ?? (() => {});
    this.add = h("button", { type: "button", class: "add-canvas", disabled: "" }, `Add to ${opts.kind}`);
    this.add.hidden = this.attached;
    this.add.addEventListener("click", () => void this.attach());
    this.send = h("button", { type: "button", class: "send-canvas", title: "Freezes it with a picture and a brief, comments on the card, and tells the Concierge" }, "Send to agents");
    this.send.hidden = !this.sends();
    this.send.addEventListener("click", () => void this.sendToAgents());
    this.queue = new SaveQueue((s) => this.save(s.text, s.empty), (s) => this.show(s));
    this.discard.addEventListener("click", () => {
      this.queue.dispose();
      this.draft = null;
      (this.opts.onDiscard ?? (() => {}))();
    });
    this.share.hidden = !this.shares();
    this.share.addEventListener("click", () => this.opts.onShare?.());
    const exportButton = iconButton(ExportIcon, "Export", () => this.showExportMenu(this.exportMenu.hidden), "export-canvas");
    exportButton.setAttribute("aria-haspopup", "menu");
    exportButton.setAttribute("aria-expanded", "false");
    for (const [label, ext] of [["Picture (.png)", "png"], ["Excalidraw file (.excalidraw)", "excalidraw"]] as const) {
      const item = h("button", { type: "button", role: "menuitem" }, label);
      item.addEventListener("click", () => {
        this.showExportMenu(false);
        void this.exportAs(ext);
      });
      this.exportMenu.append(item);
    }
    this.exportBox = h("span", { class: "export" }, exportButton, this.exportMenu);
    const tools = h("span", { class: "canvas-tools" }, this.share, this.exportBox, this.add, this.send, this.discard);
    this.el = h("aside", { class: "canvas-panel sketch-workspace", "aria-label": `Sketch for ${bead}` }, head, h("div", { class: "canvas-bar" }, this.status, tools), this.host);
    window.addEventListener("pagehide", this.leaving);
    document.addEventListener("visibilitychange", this.hidden);
  }

  /** Load the scene and the editor. A scene that can't be read is never drawn, so it can't be saved over. */
  async start() {
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.releaseModal = modal(this.el, {
      from,
      escape: () => this.opts.onClose?.(),
      keepKey: e => {
        const target = e.target as Node;
        return (e.key === "Escape" && (!this.exportMenu.hidden || this.host.contains(target)))
          || (e.key === "Tab" && target instanceof Element && this.host.contains(target)
            && (target instanceof HTMLTextAreaElement || !!target.closest('.canvas-host [role="dialog"][data-state="open"]')));
      },
    });
    this.el.querySelector<HTMLButtonElement>(".task-canvas-toggle")?.focus();
    this.host.append(h("p", { class: "canvas-note" }, "Opening the sketch…"));
    try {
      const scene = this.live
        ? this.live.initial()
        : this.attached
          ? this.call<string | null>("canvas_load", { id: this.projectId, bead: this.bead, canvas: this.canvas })
          : null;
      const [adapter, initial] = await Promise.all([this.adapter(), scene]);
      if (this.closed) return;
      this.host.replaceChildren();
      this.lib = adapter;
      this.scene = initial;
      this.editor = adapter.mount(this.host, initial, (s) => this.edited(s), this.live?.link);
    } catch (e) {
      if (this.closed) return;
      this.host.replaceChildren(h("p", { class: "canvas-note error" }, `Couldn't open this sketch: ${this.why(e)}`));
    }
  }

  /** Save what's unsaved, then take the editor down. If that save fails the
   *  canvas stays open with the reason, unless `force` says to close anyway. */
  close(force = false): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    this.forcing ||= force;
    if (force) this.force();
    this.closing ??= (async () => {
      await this.queue.flush();
      // A picture still to be written would land after a reopened canvas's own.
      await this.pictures;
      // A Send under way finishes first, so its outcome is seen: one that fails while this
      // waits keeps the canvas open saying why, until it is closed again.
      const sending = this.sending;
      if (sending && !this.forcing) await Promise.race([sending, this.forced]);
      if (sending && this.sendFailed && !this.forcing) {
        this.closing = null;
        return false;
      }
      if (this.draft && !this.draft.empty && !this.forcing) {
        this.sayUnadded(this.draft);
        this.discard.hidden = false;
        this.closing = null;
        return false;
      }
      if (this.queue.unsaved && !this.forcing) {
        this.discard.textContent = "Close without saving";
        this.discard.hidden = false;
        this.closing = null;
        return false;
      }
      this.closed = true;
      this.queue.dispose();
      window.removeEventListener("pagehide", this.leaving);
      document.removeEventListener("visibilitychange", this.hidden);
      this.showExportMenu(false);
      this.editor?.destroy();
      this.editor = null;
      this.unheard();
      this.live?.close();
      this.el.remove();
      this.releaseModal?.();
      this.releaseModal = null;
      return true;
    })();
    return this.closing;
  }

  /** Say what closing now would leave behind of `drawn`, which isn't added, and word the button for
   *  it. Only a try to close shows that button, and the next edit or Add takes it away again, so it
   *  never speaks of an older drawing. */
  private sayUnadded(drawn: { text: string; empty: boolean }) {
    const { kind } = this.opts;
    const [says, leave] =
      this.unlinked === null
        ? [`Not added yet. Add it to the ${kind} to keep it, or close without adding.`, "Close without adding"]
        : drawn.empty
          ? [`It was saved before you erased it, and the ${kind} may link to it.`, "Close"]
          : this.unlinked === drawn.text
            ? [`It was saved, but the ${kind} may not link to it. Press Add to ${kind} to finish, or close it.`, "Close"]
            : [`What you drew since it was saved isn't kept yet. Press Add to ${kind} to keep it, or close without it.`, "Close without saving"];
    this.status.textContent = says;
    this.status.classList.remove("error");
    this.discard.textContent = leave;
  }

  private edited(s: { text: string; empty: boolean }) {
    this.scene = s.text;
    // A guest's edit reaches the host's file through the room.
    if (this.live && !this.live.saves) return;
    if (this.attached) return this.queue.push(s);
    this.draft = s;
    this.add.disabled = s.empty || this.adding;
    const asked = !this.discard.hidden;
    this.discard.hidden = true;
    if (this.adding) this.status.textContent = ADDING;
    else if (this.unlinked !== null) this.sayUnadded(s);
    else if (asked) this.status.textContent = "";
  }

  /** Add a new canvas to the bead: saved with its picture, and named in a comment on the bead. */
  private async attach() {
    const draft = this.draft;
    if (this.attached || this.adding || !draft || draft.empty) return;
    this.adding = true;
    this.add.disabled = true;
    this.discard.hidden = true;
    this.status.textContent = ADDING;
    this.status.classList.remove("error");
    try {
      await this.call<Saved>("canvas_save", { ...this.key(), scene: draft.text, empty: false, linked: false });
      this.picture(draft.text, false);
      this.attached = true;
      this.add.hidden = true;
      this.send.hidden = !this.sends();
      this.share.hidden = !this.shares();
      this.discard.hidden = true;
      // An edit made while it was being added is saved like any later one.
      if (this.draft !== draft && this.draft) this.queue.push(this.draft);
      this.draft = null;
      this.status.textContent = SAVED;
      (this.opts.onAttached ?? (() => {}))();
    } catch (e) {
      // The file is written before the task's comment and label, which are all that can be unconfirmed.
      if (isUnconfirmed(e)) this.unlinked = draft.text;
      this.discard.hidden = true;
      this.status.textContent = isUnconfirmed(e)
        ? `It was saved, but Yoke can't tell whether the ${this.opts.kind} links to it yet. Press Add to ${this.opts.kind} again to finish.`
        : `Couldn't add it: ${this.why(e)}`;
      this.status.classList.add("error");
      const now = this.draft ?? draft;
      this.add.disabled = now.empty;
      if (isUnconfirmed(e) && now.text !== draft.text) this.sayUnadded(now);
    } finally {
      this.adding = false;
    }
  }

  /** Share is offered on an added canvas this Mac keeps: a guest's room is the host's to invite to. */
  private shares(): boolean {
    return this.attached && !!this.opts.onShare && !(this.live && !this.live.saves);
  }

  private showExportMenu(open: boolean) {
    this.exportMenu.hidden = !open;
    this.exportBox.querySelector(".export-canvas")?.setAttribute("aria-expanded", String(open));
    if (open) this.exportMenu.querySelector<HTMLElement>("button")?.focus();
    const listen = open ? document.addEventListener.bind(document) : document.removeEventListener.bind(document);
    listen("pointerdown", this.offMenu, true);
    listen("keydown", this.offMenu, true);
  }

  /** Write what's drawn, as it is at the click, for someone outside Yoke: a picture, or a
   *  file excalidraw.com opens. The save panel is the backend's, so only the person names the file. */
  private async exportAs(ext: "png" | "excalidraw") {
    const editor = this.editor;
    if (!editor) return this.say("The sketch isn't ready yet.");
    if (this.exporting) return;
    this.exporting = true;
    try {
      const what = ext === "png" ? { png: await blobToBase64(await editor.toPng()) } : { scene: editor.toScene() };
      const path = await this.call<string | null>("canvas_export", { name: `${this.bead}-${this.canvas}.${ext}`, ...what });
      if (!path) return;
      this.status.textContent = `Exported to ${path}`;
      this.status.classList.remove("error");
    } catch (e) {
      this.say(`Couldn't export it: ${this.why(e)}`);
    } finally {
      this.exporting = false;
    }
  }

  /** Send to agents is offered on an added canvas this Mac keeps, once there's someone to tell. */
  private sends(): boolean {
    if (this.opts.noAgents?.()) return false;
    const guest = !!this.live && !this.live.saves;
    return this.attached && (guest ? !!this.opts.askHost : !!this.opts.onSent);
  }

  /** Save what's drawn, freeze it with a picture and a brief, and tell the Concierge. */
  private sendToAgents(): Promise<void> {
    this.send.hidden = !this.sends();
    if (this.sending || this.closing || !this.sends()) return this.sending ?? Promise.resolve();
    this.sending = this.sendNow().finally(() => {
      this.sending = null;
      this.send.disabled = false;
    });
    return this.sending;
  }

  private async sendNow() {
    this.sendFailed = false;
    this.send.disabled = true;
    if (this.opts.askHost && this.live && !this.live.saves) return this.ask(this.opts.askHost);
    const onSent = this.opts.onSent!;
    this.status.textContent = "Sending to agents…";
    this.status.classList.remove("error");
    try {
      await this.queue.flush();
      const drawn = this.scene;
      if (this.queue.unsaved || drawn === null) throw new Error("it isn't saved yet, so nothing was sent.");
      if (!hasDrawing(drawn)) throw new Error("there's nothing on it. Draw something first.");
      const scene = forAgents(drawn);
      const brief = canvasBrief(scene, this.bead, this.canvas);
      if (!brief) throw new Error("it couldn't be put into words for agents.");
      const png = await this.png(scene);
      const dir = await this.call<string>("canvas_send", { ...this.key(), scene, png, brief });
      const told = await onSent(dir, png !== null).catch(() => false);
      this.sendFailed = !told;
      this.status.textContent = told ? `Sent to agents: ${dir}/` : `Saved for agents in ${dir}/, but couldn't tell the Concierge.`;
      this.status.classList.toggle("error", !told);
    } catch (e) {
      this.sendFailed = true;
      this.status.textContent = `Couldn't send it: ${this.why(e)}`;
      this.status.classList.add("error");
    }
  }

  /** A guest's Send: the host snapshots its own copy, which has every edit that reached it,
   *  and says so if there's nothing on it; this Mac's copy may not have the host's yet. */
  private async ask(askHost: (drew?: string) => Promise<void>) {
    this.status.textContent = this.words("Asking the project owner to send it to agents…");
    this.status.classList.remove("error");
    try {
      // The host snapshots its own copy: what was drawn here goes first, so it's in it.
      await this.live?.flush();
      await askHost(this.live?.drew());
      this.status.textContent = this.words("Asked the project owner to send it to agents. Your message in the chat shows how it went.");
    } catch (e) {
      this.status.textContent = `Couldn't send it: ${this.why(e)}`;
      this.status.classList.add("error");
    }
  }

  /** Save the scene at once (the page may be going away), then a picture of that same scene. */
  private async save(scene: string, empty: boolean) {
    await this.call<Saved>("canvas_save", { ...this.key(), scene, empty, linked: true });
    this.picture(scene, empty);
  }

  /**
   * Queue a picture of `scene`, saved just now. The save took the old picture
   * away, so a picture that fails or never comes leaves none, never a wrong one;
   * one for a scene saved since is skipped.
   */
  private picture(scene: string, empty: boolean) {
    const turn = ++this.saved;
    this.pictures = this.pictures.then(async () => {
      if (empty || turn !== this.saved) return;
      const png = await this.png(scene);
      if (!png || turn !== this.saved) return;
      // `of` names the scene drawn, so a picture that lands after a newer save is dropped.
      await this.call("canvas_picture", { ...this.key(), png, of: await sha256(scene) });
    }).catch(() => {});
  }

  private key() {
    return { id: this.projectId, bead: this.bead, canvas: this.canvas };
  }

  private async png(scene: string): Promise<string | null> {
    return this.lib ? picture(this.lib, scene) : null;
  }

  /** A problem sharing the canvas, in words already. */
  private say(message: string) {
    this.status.textContent = message;
    this.status.classList.add("error");
  }

  private why(e: unknown): string {
    return plainWords(this.call, e, { from: "the project folder", failed: "something went wrong." });
  }

  private show(s: SaveState) {
    this.status.textContent = s.kind === "saving" ? "Saving…" : s.kind === "saved" ? SAVED : `Couldn't save: ${this.why(s.error)}`;
    this.status.classList.toggle("error", s.kind === "failed");
    if (s.kind === "saved") this.discard.hidden = true;
  }
}

/** A PNG of `scene` for agents, base64, or null when it can't be drawn in time. */
export async function picture(lib: CanvasAdapter, scene: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), PICTURE_MS)));
  try {
    const drawn = lib.preview(scene, PICTURE_PX).then(blobToBase64);
    return await Promise.race([drawn, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The SHA-256 of `text`'s UTF-8 bytes, in lowercase hex. */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
