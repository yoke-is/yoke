// The self-hosted server's front door: a Node HTTP(S) server that passes every request, WebSockets included,
// to workerd on a private Unix socket. workerd never learns a client's address, so this is what tells the
// relay: it sets CF-Connecting-IP and X-Forwarded-Proto on every request, replacing any a client sent, unless
// a proxy the operator runs sits in front and sets them (`proxied`).
import { isIP } from "node:net";
import { createServer as createHttp, request } from "node:http";
import { createServer as createHttps } from "node:https";

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"]);

/**
 * The address the relay's per-address limits count a client by: an IPv4 address as itself, an IPv6 one by its
 * /64 (`2001:db8:aa:1::`), since one client usually holds a whole /64 and could take a new address per request.
 * An IPv4-mapped IPv6 address (`::ffff:203.0.113.4`, `::ffff:cb00:7104`, any spelling) is its IPv4 client.
 */
export function clientKey(address) {
  const plain = String(address ?? "").trim();
  const v6 = plain.replace(/%.*$/, "");
  if (isIP(v6) !== 6) return plain;
  // Eight 16-bit groups, an embedded dotted IPv4 address (`64:ff9b::198.51.100.7`) taken as its last two.
  const dotted = v6.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  const hex = dotted ? `${dotted[1]}${((+dotted[2] << 8) | +dotted[3]).toString(16)}:${((+dotted[4] << 8) | +dotted[5]).toString(16)}` : v6;
  const [head, tail] = hex.split("::");
  const parts = (part) => (part ? part.split(":") : []);
  const named = tail === undefined ? parts(head) : [...parts(head), ...Array(8 - parts(head).length - parts(tail).length).fill("0"), ...parts(tail)];
  const g = named.map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::`;
}

/** The headers workerd gets for a request from `remote`: a client's own address and protocol claims replaced. */
export function frontHeaders(headers, remote, { proxied, tls }) {
  const out = { ...headers };
  const claimed = String(out["cf-connecting-ip"] ?? "").trim();
  // A proxy's address counts only as one IP literal: a list or any other text would be a fresh bucket each time.
  out["cf-connecting-ip"] = clientKey(proxied && isIP(claimed) ? claimed : remote);
  if (!proxied || !out["x-forwarded-proto"]) out["x-forwarded-proto"] = tls ? "https" : "http";
  return out;
}

/** Listens on host:port and forwards to the workerd socket at `socketPath`. Answers the listening server. */
export function serveFront({ host, port, socketPath, proxied, cert, key, origin }) {
  const tls = !!cert;
  const headersFor = (req) => frontHeaders(req.headers, req.socket.remoteAddress, { proxied, tls });
  // With NODE_SERVER_ORIGIN set, only its host is served, so no link the server builds names another.
  const originHost = origin ? new URL(origin).host.toLowerCase() : "";
  const wrongHost = (req) => !!originHost && (req.headers.host ?? "").toLowerCase() !== originHost;
  const handle = (req, res) => {
    if (wrongHost(req)) return res.writeHead(421).end();
    const headers = headersFor(req);
    for (const h of HOP) delete headers[h];
    const upstream = request({ socketPath, method: req.method, path: req.url, headers }, (answer) => {
      const back = { ...answer.headers };
      for (const h of HOP) delete back[h];
      res.writeHead(answer.statusCode ?? 502, back);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
      answer.on("aborted", () => res.destroy());
    });
    res.on("close", () => res.writableFinished || upstream.destroy());
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "server_unavailable" }));
    });
    req.pipe(upstream);
  };
  const server = tls ? createHttps({ cert, key }, handle) : createHttp(handle);
  // A socket is joined to workerd only once workerd accepts the upgrade (101). Any other answer is passed on
  // and the connection closed, so no later request on it reaches workerd without the front's headers.
  const answerAndClose = (client, status, rawHeaders = [], body = Buffer.alloc(0)) => {
    const lines = [`HTTP/1.1 ${status}`];
    for (let i = 0; i < rawHeaders.length; i += 2) if (!HOP.has(rawHeaders[i].toLowerCase()) && rawHeaders[i].toLowerCase() !== "content-length") lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
    client.end(Buffer.concat([Buffer.from(`${[...lines, `content-length: ${body.length}`, "connection: close"].join("\r\n")}\r\n\r\n`), body]));
  };
  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    if (wrongHost(req)) return answerAndClose(client, "421 Misdirected Request");
    // The upgrade carries no body, so no framing header goes on, and its socket is never pooled.
    const headers = headersFor(req);
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    const upstream = request({ socketPath, method: req.method, path: req.url, headers, agent: false });
    const drop = () => upstream.destroy();
    client.on("close", drop);
    upstream.on("upgrade", (answer, socket, rest) => {
      client.off("close", drop);
      const lines = [`HTTP/1.1 101 ${answer.statusMessage}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      client.write(lines.join("\r\n") + "\r\n\r\n");
      if (rest?.length) client.write(rest);
      if (head?.length) socket.write(head);
      socket.pipe(client).on("close", () => socket.destroy());
      client.pipe(socket);
      client.on("close", () => socket.destroy());
      socket.on("error", () => client.destroy());
    });
    upstream.on("response", (answer) => {
      const parts = [];
      let size = 0;
      answer.on("data", (c) => (size += c.length) > 65536 ? answer.destroy() : parts.push(c));
      answer.on("end", () => answerAndClose(client, `${answer.statusCode} ${answer.statusMessage}`, answer.rawHeaders, Buffer.concat(parts)));
      answer.on("close", () => answer.complete || answerAndClose(client, "502 Bad Gateway"));
    });
    upstream.on("error", () => answerAndClose(client, "502 Bad Gateway"));
    upstream.end();
  });
  server.listen(port, host);
  return server;
}
