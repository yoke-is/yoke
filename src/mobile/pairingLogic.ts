// Pairing the phone with a Mac: scan the code the Mac shows, hand it to the app's core,
// which checks it and keeps it in the Keychain. The camera and the core are passed in.

export type Permission = "granted" | "denied" | "prompt" | "prompt-with-rationale";

/** What the app's core says about a pairing: never the key. */
export interface PairedView {
  relay: string;
  mac: string | null;
}

export interface PairDeps {
  checkPermissions(): Promise<Permission>;
  requestPermissions(): Promise<Permission>;
  /** The scanned code's text; rejects with "cancelled" when the scan is cancelled. */
  scan(): Promise<string>;
  /** The core's `pair`: rejects with a sentence to show when the code is wrong. */
  pair(link: string): Promise<PairedView>;
}

export type PairResult = { kind: "paired"; mac: string | null } | { kind: "cancelled" } | { kind: "error"; message: string };

const NO_CAMERA = "Allow Yoke to use the camera, in the iPhone's Settings, to scan the code.";

/** What a scanner failure says to the person: never the plugin's own words. */
export function scanError(e: unknown): PairResult {
  const text = String(e instanceof Error ? e.message : e);
  if (text === "cancelled") return { kind: "cancelled" };
  if (/denied|permission/i.test(text)) return { kind: "error", message: NO_CAMERA };
  if (/no camera/i.test(text)) return { kind: "error", message: "This device has no camera to scan with." };
  return { kind: "error", message: "The camera couldn't scan the code. Try again." };
}

export async function scanAndPair(d: PairDeps): Promise<PairResult> {
  let p = await d.checkPermissions().catch(() => "prompt" as Permission);
  if (p !== "granted") p = await d.requestPermissions().catch(() => "denied" as Permission);
  if (p !== "granted") return { kind: "error", message: NO_CAMERA };
  let link: string;
  try {
    link = await d.scan();
  } catch (e) {
    return scanError(e);
  }
  try {
    const p = await d.pair(link);
    return { kind: "paired", mac: p.mac };
  } catch (e) {
    return { kind: "error", message: typeof e === "string" ? e : "The code couldn't be saved. Try again." };
  }
}
