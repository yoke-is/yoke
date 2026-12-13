// Settings > Your phone: pair Yoke on an iPhone with this Mac by QR code, and
// see and unpair the phones that get its "waiting on you" alerts.
import { button, h } from "./dom";
import type { Call } from "./settings";

export interface Pairing {
  link: string;
  svg: string;
}

export interface Device {
  id: string;
  name: string;
  env: string;
  created: number;
}

const message = (e: unknown) => (e as { message?: string })?.message ?? String(e);

/** The QR code as an image: drawn from data, never inserted as markup. */
export function qrImage(svg: string): HTMLImageElement {
  return h("img", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, class: "phone-qr", alt: "QR code for pairing your phone" });
}

/** How often the list is read while a code is up, and how long a code stays up. */
export const WATCH_MS = 3000;
export const SHOW_MS = 3 * 60_000;

export function phoneSection(call: Call, now = () => Date.now()): HTMLElement {
  const el = h("section", { class: "phone" });
  let devices: Device[] = [];
  let pairing: Pairing | null = null;
  let shownAt = 0;
  let pairingNow = false;
  let listError = "";
  let status = "";
  let watch: ReturnType<typeof setInterval> | null = null;

  const hide = () => {
    pairing = null;
    if (watch) clearInterval(watch);
    watch = null;
  };
  /** What the section shows; a read that leaves it as last drawn redraws nothing. */
  const shown = () => JSON.stringify([devices, listError, status, !!pairing, pairingNow]);
  let drawn = "";
  // One read at a time; one asked for meanwhile runs once the current one ends.
  let loading = false;
  let again = false;
  const load = async (): Promise<void> => {
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    const before = new Set(devices.map((d) => d.id));
    try {
      const list = await call<Device[] | null>("phone_devices");
      devices = Array.isArray(list) ? list : [];
      listError = "";
    } catch (e) {
      listError = `Can't list your phones: ${message(e)}`;
    }
    loading = false;
    const added = pairing ? devices.filter((d) => !before.has(d.id)) : [];
    if (added.length) {
      hide();
      status = `Paired: ${added.map((d) => d.name).join(", ")}.`;
    }
    if (shown() !== drawn) draw();
    if (again) {
      again = false;
      await load();
    }
  };
  const pair = async () => {
    pairingNow = true;
    draw();
    try {
      pairing = await call<Pairing>("phone_pair");
      shownAt = now();
      status = "";
      if (watch) clearInterval(watch);
      // Until a phone shows up: a code is the room key, so it stays up only briefly.
      watch = setInterval(() => {
        if (!el.isConnected || now() - shownAt >= SHOW_MS) {
          hide();
          draw();
        } else void load();
      }, WATCH_MS);
    } catch (e) {
      status = message(e);
    }
    pairingNow = false;
    draw();
  };
  const unpair = async (d: Device) => {
    try {
      await call("phone_unpair", { device: d.id });
      status = `${d.name} won't get alerts from this Mac any more.`;
    } catch (e) {
      status = message(e);
    }
    draw();
    await load();
  };

  function draw() {
    const pairButton = button(pairingNow ? "Making a code…" : "Pair iPhone", () => void pair(), "primary");
    pairButton.disabled = pairingNow;
    const kids: (HTMLElement | null)[] = [
      h("h2", {}, "Your phone"),
      h(
        "p",
        { class: "help" },
        "Follow your projects from Yoke on your iPhone: chats, the board, and an alert when an agent is waiting on you. The phone talks to this Mac through Yoke's relay, sealed so the relay can't read it.",
      ),
      status ? h("p", { class: "notice" }, status) : null,
      listError ? h("p", { class: "notice" }, listError) : null,
      pairing
        ? h(
            "div",
            { class: "phone-pair" },
            qrImage(pairing.svg),
            h("p", { class: "help" }, "Scan this with Yoke on your iPhone and sign in as yourself. Keep it to yourself: it opens your projects. It hides once your phone pairs, or in 3 minutes."),
            button("Hide code", () => {
              hide();
              draw();
            }),
          )
        : h("div", { class: "row" }, pairButton),
      devices.length
        ? h(
            "ul",
            { class: "phone-list" },
            ...devices.map((d) => {
              const b = button("Unpair", () => void unpair(d));
              b.setAttribute("aria-label", `Unpair ${d.name}`);
              return h("li", {}, h("span", {}, d.name), b);
            }),
          )
        : null,
    ];
    el.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
    drawn = shown();
  }

  draw();
  void load();
  return el;
}
