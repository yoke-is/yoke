// Base64 for bytes headed to Rust or the relay. Converting in 32 KiB chunks keeps
// String.fromCharCode's argument list under the engine's limit on large images.

const CHUNK = 0x8000;
export const PNG_URL = "data:image/png;base64,";

export function pngBase64(picture: string): string {
  if (!picture.startsWith(PNG_URL) || picture.length === PNG_URL.length) throw new Error("The picture isn't a PNG.");
  return picture.slice(PNG_URL.length);
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

export function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return toBase64(new Uint8Array(await blob.arrayBuffer()));
}
