// The self-hosted server's front door: a Node HTTP(S) server that passes every request, WebSockets included,
// to workerd on a private Unix socket. workerd never learns a client's address, so this is what tells the
// relay: it sets CF-Connecting-IP and X-Forwarded-Proto on every request, replacing any a client sent, unless
// a proxy the operator runs sits in front and sets them (`proxied`).
import { connect, isIP } from "node:net";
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
export function serveFront({ host, port, socketPath, proxied, cert, key }) {
  const tls = !!cert;
  const headersFor = (req) => frontHeaders(req.headers, req.socket.remoteAddress, { proxied, tls });
  const handle = (req, res) => {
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
  server.on("upgrade", (req, client, head) => {
    const upstream = connect(socketPath, () => {
      const headers = headersFor(req);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) for (const v of [value].flat()) lines.push(`${name}: ${String(v).replace(/[\r\n]/g, "")}`);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const end = () => (client.destroy(), upstream.destroy());
    upstream.on("error", end);
    client.on("error", end);
  });
  server.listen(port, host);
  return server;
}
