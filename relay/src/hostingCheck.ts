const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const key = (secret: string) => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const sha256 = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
/** A request with a body is signed with the body's hash too; one without is signed as before. */
async function payload(request: Request, time: string, body?: string): Promise<Uint8Array> {
  const hash = await sha256(request.headers.get("x-yoke-preview-grant") ?? "");
  return encoder.encode(`yoke-preview-check-v1\n${request.method}\n${request.url}\n${time}\n${hash}${body === undefined ? "" : `\n${await sha256(body)}`}`);
}

/** A narrow, short-lived service proof permits the hosting account to ask the relay about one
 * preview. The key and this proof are never forwarded to user code. */
export async function createHostingCheck(url: string, grant: string, secret: string, now = Date.now(), send: { method?: string; body?: string } = {}): Promise<Request> {
  if (secret.length < 32) throw new Error("hosting access check is not configured");
  const headers = new Headers(grant ? { "x-yoke-preview-grant": grant } : {});
  const time = String(Math.floor(now / 1000)); headers.set("x-yoke-hosting-time", time);
  const request = new Request(url, { ...send, headers, signal: AbortSignal.timeout(5000) });
  const signature = await crypto.subtle.sign("HMAC", await key(secret), await payload(request, time, send.body));
  request.headers.set("x-yoke-hosting-signature", hex(new Uint8Array(signature)));
  return request;
}

/** `body` is what the caller read from the request. Left out, a request signed with a body is refused. */
export async function verifyHostingCheck(request: Request, secret: string | undefined, now = Date.now(), body?: string): Promise<boolean> {
  if (!secret || secret.length < 32) return false;
  const time = request.headers.get("x-yoke-hosting-time") ?? "";
  const signature = request.headers.get("x-yoke-hosting-signature") ?? "";
  if (!/^\d{10,11}$/.test(time) || Math.abs(Number(time) - Math.floor(now / 1000)) > 30 || !/^[a-f0-9]{64}$/.test(signature)) return false;
  return crypto.subtle.verify("HMAC", await key(secret), Uint8Array.from(signature.match(/../g)!, b => parseInt(b, 16)), await payload(request, time, body));
}
