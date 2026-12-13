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

export function phoneSection(call: Call): HTMLElement {
  const el = h("section", { class: "phone" });
  let devices: Device[] = [];
  let pairing: Pairing | null = null;
  let status = "";

  const load = async () => {
    try {
      devices = await call<Device[]>("phone_devices");
    } catch (e) {
      status = `Can't list your phones: ${message(e)}`;
    }
    draw();
  };
  const pair = async () => {
    try {
      pairing = await call<Pairing>("phone_pair");
      status = "";
    } catch (e) {
      status = message(e);
    }
    draw();
  };
  const unpair = async (d: Device) => {
    try {
      await call("phone_unpair", { device: d.id });
      status = `${d.name} won't get alerts from this Mac any more.`;
    } catch (e) {
      status = message(e);
    }
    await load();
  };

  function draw() {
    const kids: (HTMLElement | null)[] = [
      h("h2", {}, "Your phone"),
      h(
        "p",
        { class: "help" },
        "Follow your projects from Yoke on your iPhone: chats, the board, and an alert when an agent is waiting on you. The phone talks to this Mac through Yoke's relay, sealed so the relay can't read it.",
      ),
      status ? h("p", { class: "notice" }, status) : null,
      pairing
        ? h(
            "div",
            { class: "phone-pair" },
            qrImage(pairing.svg),
            h("p", { class: "help" }, "Scan this with Yoke on your iPhone and sign in as yourself. Keep it to yourself: it opens your projects."),
            button("Hide code", () => {
              pairing = null;
              draw();
            }),
          )
        : h("div", { class: "row" }, button("Pair iPhone", pair, "primary")),
      devices.length
        ? h(
            "ul",
            { class: "phone-list" },
            ...devices.map((d) => h("li", {}, h("span", {}, d.name), button("Unpair", () => void unpair(d)))),
          )
        : null,
    ];
    el.replaceChildren(...kids.filter((k): k is HTMLElement => k !== null));
  }

  draw();
  void load();
  return el;
}
