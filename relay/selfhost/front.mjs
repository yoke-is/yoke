// The self-hosted server's front door: a Node HTTP(S) server that passes every request, WebSockets included,
// to workerd on a private Unix socket. workerd never learns a client's address, so this is what tells the
// relay: it sets CF-Connecting-IP and X-Forwarded-Proto on every request, replacing any a client sent, unless
// a proxy the operator runs sits in front and sets them (`proxied`).
import { isIP } from "node:net";
import { createServer as createHttp, request } from "node:http";
import { createServer as createHttps } from "node:https";

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"]);

/** The headers workerd gets for a request from `remote`: a client's own address and protocol claims replaced. */
export function frontHeaders(headers, remote, { proxied, tls }) {
  const out = { ...headers };
  const address = String(remote ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
  // A proxy's address counts only as one IP literal: a list or any other text would be a fresh bucket each time.
  if (!proxied || !isIP(String(out["cf-connecting-ip"] ?? "").trim())) out["cf-connecting-ip"] = address;
  if (!proxied || !out["x-forwarded-proto"]) out["x-forwarded-proto"] = tls ? "https" : "http";
  return out;
}

/** Listens on host:port and forwards to the workerd socket at `socketPath`. Answers the listening server. */
export function serveFront({ host, port, socketPath, proxied, cert, key, origin }) {
  const tls = !!cert;
  const headersFor = (req) => frontHeaders(req.headers, req.socket.remoteAddress, { proxied, tls });
  // With NODE_SERVER_ORIGIN set, only its host is served, so no link the server builds names another.
  const wrongHost = (req) => !!origin && req.headers.host !== new URL(origin).host;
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
  const answerAndClose = (client, status, rawHeaders = [], body = "") => {
    const lines = [`HTTP/1.1 ${status}`];
    for (let i = 0; i < rawHeaders.length; i += 2) if (!HOP.has(rawHeaders[i].toLowerCase()) && rawHeaders[i].toLowerCase() !== "content-length") lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
    client.end(`${[...lines, `content-length: ${Buffer.byteLength(body)}`, "connection: close"].join("\r\n")}\r\n\r\n${body}`);
  };
  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    if (wrongHost(req)) return answerAndClose(client, "421 Misdirected Request");
    const upstream = request({ socketPath, method: req.method, path: req.url, headers: headersFor(req) });
    upstream.on("upgrade", (answer, socket, rest) => {
      const lines = [`HTTP/1.1 101 ${answer.statusMessage}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      client.write(lines.join("\r\n") + "\r\n\r\n");
      if (rest?.length) client.write(rest);
      if (head?.length) socket.write(head);
      socket.pipe(client).on("close", () => socket.destroy());
      client.pipe(socket);
      socket.on("error", () => client.destroy());
    });
    upstream.on("response", (answer) => {
      let body = "";
      answer.on("data", (c) => (body += c)).on("end", () => answerAndClose(client, `${answer.statusCode} ${answer.statusMessage}`, answer.rawHeaders, body));
    });
    upstream.on("error", () => answerAndClose(client, "502 Bad Gateway"));
    upstream.end();
  });
  server.listen(port, host);
  return server;
}
