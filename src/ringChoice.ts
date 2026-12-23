// Which colours a person may choose for their ring. Used by the app and by the relay, which keeps
// the choice. Agents are green, so nobody else is, and it has to be seen on Yoke's backgrounds.

/** The darker of the two backgrounds a ring is drawn on: the sidebar's. */
const BEHIND = "#f1f0ec";

const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

function light(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Whether people would call it green: from yellow-green to teal, unless it is all but gray. */
function green(hex: string): boolean {
  const [r, g, b] = rgb(hex);
  const [hi, spread] = [Math.max(r, g, b), Math.max(r, g, b) - Math.min(r, g, b)];
  if (hi !== g || spread < 0.08) return false;
  const hue = 120 + (60 * (b - r)) / spread;
  return hue >= 70 && hue <= 180;
}

/** Why a colour can't be chosen, or null when it can be. */
export function ringRefusal(hex: string): "green" | "pale" | null {
  if (green(hex)) return "green";
  return (light(BEHIND) + 0.05) / (light(hex) + 0.05) < 3 ? "pale" : null;
}

/** `value` as a colour someone may have chosen ("#7c3aed"), or null for anything else: what comes
 *  from here is six hex digits, so it is safe to put in a style. */
export function ringChoice(value: unknown): string | null {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) return null;
  const hex = value.toLowerCase();
  return ringRefusal(hex) ? null : hex;
}
