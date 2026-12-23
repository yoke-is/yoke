import { clientKey } from "../selfhost/clientKey.mjs";

/** The sender's address as every per-address limit counts it: an IPv6 one by its /64. */
export const senderAddress = (request: Request) => clientKey(request.headers.get("cf-connecting-ip") ?? "unknown");
