# Yoke server

The same server Yoke hosts at yoke.is, packaged to run on your own machine with
[workerd](https://github.com/cloudflare/workerd), the open-source Workers runtime. No Cloudflare account
is needed. It needs Node.js 20.12 or later.

Once, in this folder: `npm install` (it fetches workerd for this machine), then
`cp yoke-server.env.example yoke-server.env && chmod 600 yoke-server.env` and fill in your Clerk
instance's settings there. Then, to run it:

```sh
node yoke-server.mjs
```

It refuses to start until the four Clerk settings are filled in, listens only on `127.0.0.1:8787`
until `YOKE_LISTEN` says otherwise, and won't listen on another address over plain HTTP: set
`YOKE_TLS_CERT` and `YOKE_TLS_KEY`, or run it behind a reverse proxy that serves HTTPS. Projects are
kept in `./data` (`YOKE_DATA`), which survives restarts; stop the server before backing it up.

Rate limits are counted in the server's memory and reset when it restarts. Behind a reverse proxy, set
`YOKE_TRUST_PROXY=1` and have the proxy overwrite `CF-Connecting-IP` and `X-Forwarded-Proto` with the
client's address and protocol: the limits per address count what it sets. Have it pass on the client's
`Host` as well (nginx needs `proxy_set_header Host $host;`), or `NODE_SERVER_ORIGIN` (below) answers
every request with 421. Yoke's hosted extras
(credits, Memory, Google natural voice, preview deploys) are off on a server you run.

Set `NODE_SERVER_ORIGIN` to the address people reach the server at (`https://yoke.example.com`). Paired
Macs sign their connections to it, and the server then answers a request for any other host with 421,
a local `curl http://127.0.0.1:8787/api/health` included: send `-H 'Host: yoke.example.com'` with it.
